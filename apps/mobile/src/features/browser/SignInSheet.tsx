import type { PreviewStreamLoginFieldKind } from "@t3tools/client-runtime/preview/server-browser-stream";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View, type TextInputInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import type { PreviewStreamViewerLoginResult } from "./preview-stream-document";
import type { PreviewStreamRef } from "./PreviewStreamWebView";
import {
  afterSignIn,
  hasSignInValues,
  keptSignInValues,
  NO_SIGN_IN_VALUES,
  signInFieldProps,
  signInKinds,
  signInRequest,
  signInRequestId,
  signInSite,
  type SignInNotice,
  type SignInValues,
} from "./signIn";

interface FillingSheet {
  readonly setBusy: (busy: boolean) => void;
  readonly setValues: (update: (current: SignInValues) => SignInValues) => void;
  readonly setNotice: (notice: SignInNotice | null) => void;
  readonly setSiteLost: (lost: boolean) => void;
  readonly setNextPage: (next: boolean) => void;
  readonly nextPageRef: { current: boolean };
  readonly onClose: () => void;
}

/**
 * What the sheet does with a fill's answer. Built outside the component, so a pending answer
 * holds only a box the sheet empties when it goes, and the kinds sent. A state setter would keep
 * the sheet's last values reachable, so the setters live in the box, not in the answer.
 */
function answerFill(
  box: { current: FillingSheet | null },
  sent: ReadonlyArray<PreviewStreamLoginFieldKind>,
) {
  return (result: PreviewStreamViewerLoginResult) => {
    const sheet = box.current;
    if (!sheet) return;
    sheet.setBusy(false);
    const step = afterSignIn(sent, result);
    // The fields are locked while a fill is on its way, so what was sent is what they hold.
    sheet.setValues((current) =>
      step.next === "done" ? NO_SIGN_IN_VALUES : keptSignInValues(current, result),
    );
    sheet.setNotice(step.notice);
    if (step.next === "siteLost") sheet.setSiteLost(true);
    if (step.next === "done") sheet.onClose();
    if (step.next === "nextPage") {
      sheet.nextPageRef.current = true;
      sheet.setNextPage(true);
    }
  };
}

/**
 * A native form a password manager can fill, typed into the streamed page's own sign-in fields.
 * Its values live only here: filled ones go at once, and closing it drops the rest.
 */
export function SignInSheet(props: {
  /** The page's origin as the server answered when the sheet opened; fills go only to it. */
  readonly origin: string;
  readonly login: PreviewStreamRef["login"];
  /** Whether this viewer holds control, which a fill needs. */
  readonly ready: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const site = signInSite(props.origin);
  const [values, setValues] = useState<SignInValues>(NO_SIGN_IN_VALUES);
  const [notice, setNotice] = useState<SignInNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [siteLost, setSiteLost] = useState(false);
  // After a login's first page the form gives way to a banner, so the page can be used.
  const [nextPage, setNextPage] = useState(false);
  const nextPageRef = useRef(false);
  const passwordField = useRef<TextInputInstance>(null);
  const codeField = useRef<TextInputInstance>(null);
  const filling = useRef<FillingSheet | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a fill still on its way when the sheet goes must not keep its setters, and with them its values
  useEffect(
    () => () => {
      filling.current = null;
    },
    [],
  );
  const canFill = props.ready && !busy && !siteLost && hasSignInValues(values);

  const close = () => {
    setValues(NO_SIGN_IN_VALUES);
    props.onClose();
  };
  const fill = () => {
    if (!canFill) return;
    setBusy(true);
    setNotice(null);
    filling.current = {
      setBusy,
      setValues,
      setNotice,
      setSiteLost,
      setNextPage,
      nextPageRef,
      onClose: props.onClose,
    };
    const answer = answerFill(filling, signInKinds(values));
    void props.login(signInRequest(signInRequestId(), site.origin, values)).then(answer);
  };
  const noticeText = notice ? signInNoticeText(gt, notice) : null;

  if (nextPage) {
    return (
      <View className="absolute inset-x-3 top-3 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
        <AppText accessibilityLiveRegion="polite" className="text-sm text-secondary-foreground">
          {noticeText ??
            gt`Filled what this page asks for. Continue on the page, then fill the rest here.`}
        </AppText>
        <View className="flex-row justify-end gap-3">
          {/* Like the sheet, the banner stays while a fill is on its way. */}
          <Button label={gt`Cancel`} tone="text" disabled={busy} onPress={close} />
          {siteLost ? null : (
            <Button
              label={gt`Fill the rest`}
              tone="secondary"
              loading={busy}
              disabled={!canFill}
              onPress={fill}
            />
          )}
        </View>
      </View>
    );
  }

  return (
    <Sheet
      title={gt({ context: "sheet title, fills a web page's login" })`Sign in`}
      // A fill's answer decides whether the sheet closes or gives way to the banner, so the
      // sheet can't start closing while one is on its way.
      dismissDisabled={busy}
      onClose={() => {
        // Unmounting the form for the banner may still report a dismissal.
        if (!nextPageRef.current) close();
      }}
    >
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 14 }}
      >
        <View className="flex-row items-center gap-2">
          <SymbolView
            name={site.plainHttp ? "exclamationmark.triangle" : { ios: "lock", android: "lock" }}
            size={15}
            tintColorClassName={
              site.plainHttp ? "accent-danger-foreground" : "accent-foreground-muted"
            }
            type="monochrome"
          />
          <AppText
            selectable
            accessibilityLabel={gt`Fills into ${{ origin: site.origin }}`}
            className="min-w-0 flex-1 font-mono text-sm text-foreground"
          >
            {site.origin}
          </AppText>
        </View>
        {site.plainHttp ? (
          <AppText accessibilityRole="alert" className="text-sm text-danger-foreground">
            {gt`This page isn't encrypted. Anyone on the network between this server and the site could read what you fill in.`}
          </AppText>
        ) : null}
        <AppTextInput
          accessibilityLabel={gt`Username`}
          placeholder={gt`Username`}
          value={values.username}
          onChangeText={(username) => setValues((current) => ({ ...current, username }))}
          editable={!siteLost && !busy}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          {...signInFieldProps("username", Platform.OS)}
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => passwordField.current?.focus()}
        />
        <AppTextInput
          ref={passwordField}
          accessibilityLabel={gt`Password`}
          placeholder={gt`Password`}
          value={values.password}
          onChangeText={(password) => setValues((current) => ({ ...current, password }))}
          editable={!siteLost && !busy}
          {...signInFieldProps("password", Platform.OS)}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => codeField.current?.focus()}
        />
        <AppTextInput
          ref={codeField}
          accessibilityLabel={gt`One-time code`}
          placeholder={gt`One-time code`}
          value={values.oneTimeCode}
          onChangeText={(oneTimeCode) => setValues((current) => ({ ...current, oneTimeCode }))}
          editable={!siteLost && !busy}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          {...signInFieldProps("oneTimeCode", Platform.OS)}
          returnKeyType="done"
          onSubmitEditing={fill}
        />
        {noticeText ? (
          <AppText accessibilityLiveRegion="polite" className="text-sm text-foreground">
            {noticeText}
          </AppText>
        ) : null}
        {props.ready ? null : (
          <AppText className="text-sm text-foreground-muted">
            {gt`Take control of the tab to fill.`}
          </AppText>
        )}
        <Button label={gt`Fill`} tone="primary" loading={busy} disabled={!canFill} onPress={fill} />
        <AppText className="text-xs text-foreground-muted">
          {gt`Fill types into the page's own sign-in fields and never submits. An agent using this tab can read what you fill in and act as you.`}
        </AppText>
      </SheetScrollView>
    </Sheet>
  );
}

function signInNoticeText(gt: ReturnType<typeof useGT>, notice: SignInNotice) {
  switch (notice.outcome) {
    case "noField":
      return gt`This page has no sign-in field for these values, so nothing was typed.`;
    case "siteChanged":
      // A page that left as it was being filled got some of it first.
      if (notice.typed) {
        return notice.origin
          ? gt`The page moved to ${{ origin: notice.origin }} as it was being filled, so the rest wasn't typed and the values were cleared. Check the page.`
          : gt`The page left this site as it was being filled, so the rest wasn't typed and the values were cleared. Check the page.`;
      }
      // An empty origin is a page with no site to name, like about:blank.
      return notice.origin
        ? gt`The page moved to ${{ origin: notice.origin }} after you opened this, so nothing was typed and the values were cleared. Open Sign in again to fill that site.`
        : gt`The page left this site after you opened this, so nothing was typed and the values were cleared.`;
    case "crossSiteFrame":
      return notice.origin
        ? gt`The sign-in fields look to be in a frame from ${{ origin: notice.origin }}, another site, so nothing was typed.`
        : gt`The sign-in fields look to be in a frame from another site, so nothing was typed.`;
    case "notInControl":
      return gt`Take control of the tab first. Nothing was typed.`;
    case "notSent":
      return gt`The browser isn't connected, so nothing was sent.`;
    case "connectionLost":
      return gt`The connection dropped before the page answered. Check the page before you try again.`;
    case "failed":
      return gt`The page didn't take the values. Check it before you try again.`;
    case "unsure":
      return unsureText(gt, notice.unsure);
    case "partly":
      // A value goes only into a field the page names for it, so these weren't typed.
      return [
        unsureText(gt, notice.unsure),
        ...(notice.refused ?? []).map((kind) =>
          kind === "username"
            ? gt`The page's field didn't take the username as it is, so it wasn't typed. Check it, or enter it on the page yourself.`
            : kind === "password"
              ? gt`The page's field didn't take the password as it is, so it wasn't typed. Check it, or enter it on the page yourself.`
              : gt`The page's field didn't take the one-time code as it is, so it wasn't typed. Check it, or enter it on the page yourself.`,
        ),
        ...notice.missing.map((kind) =>
          kind === "username"
            ? gt`No field on this page is clearly for the username, so it wasn't typed. If the page asks for it, enter it yourself, or go on to the next page and fill the rest here.`
            : kind === "password"
              ? gt`No field on this page is clearly for the password, so it wasn't typed. If the page asks for it, enter it yourself, or go on to the next page and fill the rest here.`
              : gt`No field on this page is clearly for the one-time code, so it wasn't typed. If the page asks for it, enter it yourself, or go on to the next page and fill the rest here.`,
        ),
      ]
        .filter(Boolean)
        .join(" ");
  }
}

function unsureText(
  gt: ReturnType<typeof useGT>,
  unsure: ReadonlyArray<PreviewStreamLoginFieldKind>,
) {
  return unsure
    .map((kind) =>
      kind === "username"
        ? gt`The page has more than one field the username could go in, so it wasn't typed. Enter it on the page yourself.`
        : kind === "password"
          ? gt`The page has more than one field the password could go in, so it wasn't typed. Enter it on the page yourself.`
          : gt`The page has more than one field the one-time code could go in, so it wasn't typed. Enter it on the page yourself.`,
    )
    .join(" ");
}
