import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";
import { installPageWorld } from "./PageWorld.ts";
import { installPasskeyBridge } from "./PasskeyBridge.ts";

const base64Url = (bytes: ReadonlyArray<number>) => Buffer.from(bytes).toString("base64url");
const bytesOf = (buffer: ArrayBuffer | null) => (buffer ? [...new Uint8Array(buffer)] : null);

const assertionData = {
  credentialId: base64Url([1, 2, 3]),
  clientDataJSON: base64Url([4]),
  authenticatorData: base64Url([5]),
  signature: base64Url([6, 7]),
  userHandle: base64Url([8]),
  extensions: { prf: { results: { first: base64Url([9]) } } },
};

const illegalInvocation = (): never => {
  throw new TypeError("Illegal invocation");
};

const install = (respond: (channel: string) => unknown) => {
  const nativeCreate = vi.fn(async () => "native-create");
  const nativeGet = vi.fn(async () => "native-get");
  class FakeCredentialsContainer {
    create() {
      return nativeCreate();
    }
    get() {
      return nativeGet();
    }
  }
  class FakePublicKeyCredential {
    get id() {
      return illegalInvocation();
    }
    get response() {
      return illegalInvocation();
    }
  }
  class FakeAttestationResponse {
    get clientDataJSON() {
      return illegalInvocation();
    }
  }
  class FakeAssertionResponse {
    get signature() {
      return illegalInvocation();
    }
  }
  vi.stubGlobal("CredentialsContainer", FakeCredentialsContainer);
  vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
  vi.stubGlobal("AuthenticatorAttestationResponse", FakeAttestationResponse);
  vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertionResponse);

  const invoke = vi.fn(async (channel: string, _publicKey: unknown) => respond(channel));
  installPasskeyBridge(invoke);
  return {
    invoke,
    nativeCreate,
    nativeGet,
    credentials: new FakeCredentialsContainer() as unknown as CredentialsContainer,
    FakePublicKeyCredential,
    FakeAttestationResponse,
    FakeAssertionResponse,
  };
};

describe("installPasskeyBridge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves passkey sign-in through the main process with a credential pages can verify", async () => {
    const { invoke, credentials, FakePublicKeyCredential, FakeAssertionResponse } = install(() => ({
      success: true,
      data: assertionData,
    }));
    const challenge = new Uint8Array([0, 1, 2, 3]).subarray(1);

    const credential = (await credentials.get({
      publicKey: {
        challenge,
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        extensions: { onHint: () => {} } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential;

    assert.deepStrictEqual(invoke.mock.calls[0], [
      PASSKEY_GET_CHANNEL,
      {
        challenge: new Uint8Array([1, 2, 3]),
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        extensions: {},
      },
    ]);
    const response = credential.response as AuthenticatorAssertionResponse;
    assert.instanceOf(credential, FakePublicKeyCredential);
    assert.instanceOf(response, FakeAssertionResponse);
    assert.strictEqual(credential.id, assertionData.credentialId);
    assert.deepStrictEqual(bytesOf(credential.rawId), [1, 2, 3]);
    assert.deepStrictEqual(bytesOf(response.signature), [6, 7]);
    assert.deepStrictEqual(bytesOf(response.userHandle), [8]);
    assert.deepStrictEqual(
      bytesOf(credential.getClientExtensionResults().prf?.results?.first as ArrayBuffer),
      [9],
    );
    assert.deepStrictEqual(credential.toJSON(), {
      id: assertionData.credentialId,
      rawId: assertionData.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: assertionData.clientDataJSON,
        authenticatorData: assertionData.authenticatorData,
        signature: assertionData.signature,
        userHandle: assertionData.userHandle,
      },
      clientExtensionResults: { prf: { results: { first: base64Url([9]) } } },
    });
  });

  it("rejects as soon as the page aborts, without waiting on the system sheet", async () => {
    const { credentials } = install(() => new Promise(() => {}));
    const controller = new AbortController();

    const pending = credentials
      .get({ publicKey: { challenge: new Uint8Array([1]) }, signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();

    const error = await pending;
    assert.instanceOf(error, DOMException);
    assert.strictEqual((error as DOMException).name, "AbortError");
  });
});

// Chromium's answers on a Mac build without the bridge, where passkey requests never settle.
const stubUnbridgedMac = () => {
  const nativeCreate = vi.fn(async (_options?: unknown) => "native-create");
  const nativeGet = vi.fn((options?: CredentialRequestOptions) =>
    options?.publicKey ? new Promise(() => {}) : Promise.resolve("native-get"),
  );
  class FakeCredentialsContainer {
    create(options?: unknown) {
      return nativeCreate(options);
    }
    get(options?: CredentialRequestOptions) {
      return nativeGet(options);
    }
  }
  const FakePublicKeyCredential = {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => false,
    isConditionalMediationAvailable: async () => true,
    getClientCapabilities: async () => ({
      conditionalGet: true,
      hybridTransport: true,
      passkeyPlatformAuthenticator: true,
      userVerifyingPlatformAuthenticator: false,
      relatedOrigins: true,
    }),
  };
  vi.stubGlobal("CredentialsContainer", FakeCredentialsContainer);
  vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
  return {
    nativeCreate,
    nativeGet,
    credentials: new FakeCredentialsContainer() as unknown as CredentialsContainer,
    publicKeyCredential: FakePublicKeyCredential as unknown as typeof PublicKeyCredential,
  };
};

const errorName = (request: Promise<unknown>) =>
  request.then(
    () => "resolved",
    (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
  );

const publicKey = { challenge: new Uint8Array([1]), rpId: "example.com", timeout: 6000 };

describe("installPageWorld passkeys", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses passkey requests at once on a Mac without the bridge, and the next call still works", async () => {
    const { credentials, nativeCreate, nativeGet } = stubUnbridgedMac();
    installPageWorld({ platform: "darwin" });

    const conditional = errorName(credentials.get({ publicKey, mediation: "conditional" }));
    assert.strictEqual(await errorName(credentials.get({ publicKey })), "NotAllowedError");
    assert.strictEqual(await conditional, "NotAllowedError");
    assert.strictEqual(await errorName(credentials.get({ publicKey })), "NotAllowedError");
    assert.strictEqual(
      await errorName(
        credentials.create({
          publicKey: {
            challenge: new Uint8Array([1]),
            rp: { name: "Example" },
            user: { id: new Uint8Array([2]), name: "user", displayName: "User" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          },
        }),
      ),
      "NotAllowedError",
    );
    assert.strictEqual(nativeGet.mock.calls.length, 0);
    assert.strictEqual(nativeCreate.mock.calls.length, 0);

    const controller = new AbortController();
    controller.abort();
    assert.strictEqual(
      await errorName(credentials.get({ publicKey, signal: controller.signal })),
      "AbortError",
    );
  });

  it("leaves password and federated requests to Chromium on a Mac without the bridge", async () => {
    const { credentials, nativeCreate, nativeGet } = stubUnbridgedMac();
    installPageWorld({ platform: "darwin" });

    assert.strictEqual(
      await (credentials.get({ password: true } as CredentialRequestOptions) as Promise<unknown>),
      "native-get",
    );
    assert.strictEqual(
      await (credentials.get({
        identity: { providers: [{ configURL: "https://idp.example/config.json" }] },
      } as CredentialRequestOptions) as Promise<unknown>),
      "native-get",
    );
    assert.strictEqual(
      await (credentials.create({
        password: { id: "user", password: "secret" },
      } as CredentialCreationOptions) as Promise<unknown>),
      "native-create",
    );
    assert.strictEqual(nativeGet.mock.calls.length, 2);
    assert.strictEqual(nativeCreate.mock.calls.length, 1);
  });

  it("reports no passkey support on a Mac without the bridge", async () => {
    const { publicKeyCredential } = stubUnbridgedMac();
    installPageWorld({ platform: "darwin" });

    assert.isFalse(await publicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
    assert.isFalse(await publicKeyCredential.isConditionalMediationAvailable());
    assert.deepStrictEqual(await publicKeyCredential.getClientCapabilities(), {
      conditionalCreate: false,
      conditionalGet: false,
      hybridTransport: false,
      passkeyPlatformAuthenticator: false,
      userVerifyingPlatformAuthenticator: false,
      relatedOrigins: true,
    });
  });

  it("keeps the bridge when the guest has one", async () => {
    const { credentials, nativeGet, publicKeyCredential } = stubUnbridgedMac();
    const invoke = vi.fn(async (_channel: string, _publicKey: unknown) => ({
      success: false,
      error: "InvalidStateError",
    }));
    installPageWorld({ invokePasskey: invoke });

    assert.strictEqual(await errorName(credentials.get({ publicKey })), "InvalidStateError");
    assert.strictEqual(invoke.mock.calls[0]?.[0], PASSKEY_GET_CHANNEL);
    assert.strictEqual(nativeGet.mock.calls.length, 0);
    assert.isTrue(await publicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  });

  it("leaves other platforms to Chromium", async () => {
    for (const platform of ["linux", "win32"]) {
      vi.stubGlobal("window", {});
      const { credentials, nativeGet, publicKeyCredential } = stubUnbridgedMac();
      const nativeGetMethod = CredentialsContainer.prototype.get;
      installPageWorld({ platform });

      assert.strictEqual(CredentialsContainer.prototype.get, nativeGetMethod);
      void credentials.get({ publicKey });
      assert.strictEqual(nativeGet.mock.calls.length, 1);
      assert.isTrue(await publicKeyCredential.isConditionalMediationAvailable());
      vi.unstubAllGlobals();
    }
  });
});
