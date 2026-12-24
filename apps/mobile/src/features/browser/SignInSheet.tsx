import type { PreviewStreamLoginFieldKind } from "@t3tools/client-runtime/preview/server-browser-stream";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View, type TextInputInstance } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import type {
  PreviewStreamPlaceTap,
  PreviewStreamViewerLoginResult,
} from "./preview-stream-document";
import type { PreviewStreamRef } from "./PreviewStreamWebView";
import {
  afterPlace,
  afterSignIn,
  hasSignInValues,
  keptSignInValues,
  NO_SIGN_IN_VALUES,
  signInFieldProps,
  signInKinds,
  signInPlaceRequest,
  signInRequest,
  signInRequestId,
  signInSite,
  type SignInNotice,
  type SignInPlaceNotice,
  type SignInValues,
} from "./signIn";

/** Hands the page's next taps to the sheet, or with null gives them back to the page. */
export type SignInPlaceMode = (onTap: ((tap: PreviewStreamPlaceTap) => void) | null) => void;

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

interface PlacingSheet {
  /** A placement on its way, which further taps wait behind. */
  inFlight: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly setValues: (update: (current: SignInValues) => SignInValues) => void;
  readonly setNotice: (notice: SignInNotice | null) => void;
  readonly setPlaceNotice: (notice: SignInPlaceNotice | null) => void;
  readonly setSiteLost: (lost: boolean) => void;
  readonly endPlacing: () => void;
}

/** What the sheet does with a placement's answer; like `answerFill`, it holds no value. */
function answerPlace(box: { current: PlacingSheet | null }) {
  return (result: PreviewStreamViewerLoginResult) => {
    const sheet = box.current;
    if (!sheet) return;
    sheet.inFlight = false;
    sheet.setBusy(false);
    const step = afterPlace(result);
    if (step.next === "again") {
      sheet.setPlaceNotice(step.notice);
      return;
    }
    sheet.setValues((current) => keptSignInValues(current, result));
    sheet.setNotice(step.notice);
    if (step.next === "siteLost") sheet.setSiteLost(true);
    sheet.endPlacing();
  };
}

/**
 * Sends one value to the field under each tap until one takes it. The page holds the tap mode
 * only while place mode is on, so this, and the value in it, goes when place mode ends.
 */
function placeAtTaps(
  box: { current: PlacingSheet | null },
  login: PreviewStreamRef["login"],
  origin: string,
  kind: PreviewStreamLoginFieldKind,
  value: string,
) {
  return (tap: PreviewStreamPlaceTap) => {
    const sheet = box.current;
    if (!sheet || sheet.inFlight) return;
    sheet.inFlight = true;
    sheet.setBusy(true);
    sheet.setPlaceNotice(null);
    void login(signInPlaceRequest(signInRequestId(), origin, kind, value, tap)).then(
      answerPlace(box),
    );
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
  readonly onPlaceMode: SignInPlaceMode;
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
  // The value a tap on the page places, while the sheet gives way to a bar over the page.
  const [placing, setPlacing] = useState<PreviewStreamLoginFieldKind | null>(null);
  const [placeNotice, setPlaceNotice] = useState<SignInPlaceNotice | null>(null);
  const placingBox = useRef<PlacingSheet | null>(null);
  // Unmounting the form for the bar may still report a dismissal, even once the form is back:
  // each sheet shown answers only for its own opening.
  const placingRef = useRef(false);
  const [opening, setOpening] = useState(0);
  const openingRef = useRef(0);
  const { onPlaceMode } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an answer still on its way when the sheet goes must not keep its setters, and the page's taps go back to it
  useEffect(
    () => () => {
      filling.current = null;
      placingBox.current = null;
      onPlaceMode(null);
    },
    [onPlaceMode],
  );
  const canFill = props.ready && !busy && !siteLost && hasSignInValues(values);
  const canPlace = (kind: PreviewStreamLoginFieldKind) =>
    props.ready && !busy && !siteLost && values[kind] !== "";

  const endPlacing = () => {
    placingRef.current = false;
    placingBox.current = null;
    onPlaceMode(null);
    setPlacing(null);
    setPlaceNotice(null);
  };
  const startPlacing = (kind: PreviewStreamLoginFieldKind) => {
    if (!canPlace(kind)) return;
    setNotice(null);
    setPlaceNotice(null);
    setPlacing(kind);
    placingRef.current = true;
    openingRef.current += 1;
    setOpening(openingRef.current);
    placingBox.current = {
      inFlight: false,
      setBusy,
      setValues,
      setNotice,
      setPlaceNotice,
      setSiteLost,
      endPlacing,
    };
    onPlaceMode(placeAtTaps(placingBox, props.login, site.origin, kind, values[kind]));
  };
  // Cancel drops the value it was placing, as leaving the screen drops them all.
  const cancelPlacing = () => {
    const kind = placing;
    endPlacing();
    if (kind) setValues((current) => ({ ...current, [kind]: "" }));
  };
  const tapButton = (kind: PreviewStreamLoginFieldKind) =>
    values[kind] !== "" && !siteLost ? (
      <View className="flex-row justify-end">
        <Button
          label={gt`Tap its field`}
          tone="text"
          size="compact"
          disabled={!canPlace(kind)}
          onPress={() => startPlacing(kind)}
        />
      </View>
    ) : null;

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

  if (placing) {
    return (
      <View className="absolute inset-x-3 top-3 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
        <AppText accessibilityLiveRegion="polite" className="text-sm text-secondary-foreground">
          {placing === "username"
            ? gt`Tap the field for the username on ${{ host: site.host }}.`
            : placing === "password"
              ? gt`Tap the field for the password on ${{ host: site.host }}.`
              : gt`Tap the field for the one-time code on ${{ host: site.host }}.`}
        </AppText>
        {placeNotice ? (
          <AppText accessibilityLiveRegion="polite" className="text-sm text-secondary-foreground">
            {placeNoticeText(gt, placing, placeNotice)}
          </AppText>
        ) : null}
        <View className="flex-row items-center justify-end gap-3">
          {busy ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
          {/* Like Fill, a placement on its way is answered before the bar can go. */}
          <Button label={gt`Cancel`} tone="text" disabled={busy} onPress={cancelPlacing} />
        </View>
      </View>
    );
  }

  if (nextPage) {
    return (
      <View className="absolute inset-x-3 top-3 gap-3 rounded-xl border border-secondary-border bg-secondary p-4">
        <AppText accessibilityLiveRegion="polite" className="text-sm text-secondary-foreground">
          {noticeText ??
            gt`Filled what this page asks for. Continue on the page, then fill the rest here.`}
        </AppText>
        {siteLost
          ? null
          : signInKinds(values).map((kind) => (
              <View key={kind} className="flex-row items-center justify-between gap-3">
                <AppText className="text-sm text-secondary-foreground">
                  {kind === "username"
                    ? gt`Username`
                    : kind === "password"
                      ? gt`Password`
                      : gt`One-time code`}
                </AppText>
                <Button
                  label={gt`Tap its field`}
                  tone="text"
                  size="compact"
                  disabled={!canPlace(kind)}
                  onPress={() => startPlacing(kind)}
                />
              </View>
            ))}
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
        // Unmounting the form for the banner or the bar may still report a dismissal.
        if (nextPageRef.current || placingRef.current || opening !== openingRef.current) return;
        close();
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
        {tapButton("username")}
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
        {tapButton("password")}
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
        {tapButton("oneTimeCode")}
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
      return gt`This page doesn't mark a field for these values, so nothing was typed. Use Tap its field to type one into the field you choose.`;
    case "placed":
      return placedText(gt, notice.kind, notice.field);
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
        : gt`The sign-in fields look to be in a frame that can't be typed into from here, so nothing was typed.`;
    case "notInControl":
      return gt`Take control of the tab first. Nothing was typed.`;
    case "notSent":
      return gt`The browser isn't connected, so nothing was sent.`;
    case "connectionLost":
      return gt`The connection dropped before the page answered. Check the page before you try again.`;
    case "failed":
      return gt`The page didn't take the values. Check it before you try again.`;
    case "partly":
      // Fill types only into fields the page marks; these wait for a tap or the next page.
      return [
        ...(notice.refused ?? []).map((kind) => refusedText(gt, kind)),
        ...notice.left.map((kind) =>
          kind === "username"
            ? gt`The page doesn't mark one field for the username, so it wasn't typed. Tap its field, or go on to the next page and fill the rest there.`
            : kind === "password"
              ? gt`The page doesn't mark one field for the password, so it wasn't typed. Tap its field, or go on to the next page and fill the rest there.`
              : gt`The page doesn't mark one field for the one-time code, so it wasn't typed. Tap its field, or go on to the next page and fill the rest there.`,
        ),
      ].join(" ");
  }
}

function refusedText(gt: ReturnType<typeof useGT>, kind: PreviewStreamLoginFieldKind) {
  return kind === "username"
    ? gt`The page's field didn't take the username as it is, so it wasn't typed. Check it, or enter it on the page yourself.`
    : kind === "password"
      ? gt`The page's field didn't take the password as it is, so it wasn't typed. Check it, or enter it on the page yourself.`
      : gt`The page's field didn't take the one-time code as it is, so it wasn't typed. Check it, or enter it on the page yourself.`;
}

/** Which kind of field took a tapped value, so a tap on the wrong one shows. */
function placedText(
  gt: ReturnType<typeof useGT>,
  kind: PreviewStreamLoginFieldKind,
  field: Extract<SignInNotice, { readonly outcome: "placed" }>["field"],
) {
  if (kind === "password") return gt`Password typed into the password field.`;
  if (kind === "username") {
    switch (field) {
      case "email":
        return gt`Username typed into the email field.`;
      case "tel":
        return gt`Username typed into the phone number field.`;
      case "number":
        return gt`Username typed into the number field.`;
      default:
        return gt`Username typed into the text field.`;
    }
  }
  switch (field) {
    case "boxes":
      return gt`One-time code typed into the code boxes.`;
    case "email":
      return gt`One-time code typed into the email field.`;
    case "tel":
      return gt`One-time code typed into the phone number field.`;
    case "number":
      return gt`One-time code typed into the number field.`;
    default:
      return gt`One-time code typed into the text field.`;
  }
}

/** Why a tap typed nothing; the bar stays for another tap. */
function placeNoticeText(
  gt: ReturnType<typeof useGT>,
  kind: PreviewStreamLoginFieldKind,
  notice: SignInPlaceNotice,
) {
  switch (notice.outcome) {
    case "notField":
      return gt`Nothing under that tap can take the value, so nothing was typed. Tap the field itself, or type the value into the page yourself.`;
    case "moved":
      return gt`The page changed since the picture you tapped, so nothing was typed. Tap the field again.`;
    case "refused":
      return refusedText(gt, kind);
    case "crossSiteFrame":
      return notice.origin
        ? gt`That field is in a frame from ${{ origin: notice.origin }}, another site, so nothing was typed.`
        : gt`That field is in a frame that can't be typed into from here, so nothing was typed.`;
    case "wrongField":
      switch (notice.field) {
        case "notPassword":
          return gt`A password only goes in a password field, so nothing was typed. Tap the password field.`;
        case "newPassword":
          return gt`That field is for a new password, so nothing was typed. Tap the field for your current password.`;
        case "password":
          return kind === "username"
            ? gt`That's a password field, so the username wasn't typed. Tap the field for the username.`
            : gt`That's a password field, so the one-time code wasn't typed. Tap the field for the code.`;
      }
  }
}
