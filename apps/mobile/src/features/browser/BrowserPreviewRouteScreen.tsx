import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizePreviewUrl, previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { Platform, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useAppForeground, isAppForeground } from "../../lib/appState";
import { useThreadServerBrowserTabs } from "../../state/preview";
import { usePreparedConnection } from "../../state/session";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { BrowserTabMenu } from "./BrowserTabMenu";
import { browserTabTitle, browserTabUrl, latestBrowserTab } from "./browserTabs";
import {
  PreviewStreamWebView,
  type PreviewPictureInPictureState,
  type PreviewStreamRef,
} from "./PreviewStreamWebView";
import {
  retainPreviewStreamControl,
  type PreviewStreamHeldControl,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { pinnableSignInOrigin, signInRequestId } from "./signIn";
import { SignInSheet, type SignInPlaceMode } from "./SignInSheet";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

type BrowserPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId?: string;
}>;

export function BrowserPreviewRouteScreen({ route }: BrowserPreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim()) {
    return <BrowserUnavailableScreen onClose={onClose} />;
  }
  return (
    <BrowserPreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      initialTabId={route.params.tabId ?? null}
      onClose={onClose}
    />
  );
}

function BrowserUnavailableScreen({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ paddingTop: contentTopInset, paddingBottom: insets.bottom }}
    >
      <SheetHeader
        title={gt({ context: "screen title" })`Browser`}
        onClose={onClose}
        accessibilityLabel={gt`Close browser`}
      />
    </View>
  );
}

function BrowserPreviewScreen({
  environmentId,
  threadId,
  initialTabId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialTabId: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { themeVariables } = useAppearancePreferences();
  const prepared = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [canControl, setCanControl] = useState(false);
  // The origin the server answered when Sign in was chosen, null while it is asked; the sheet
  // holds the values. A tab change or leaving the screen drops it, and with it any late answer.
  const [signIn, setSignIn] = useState<{
    readonly tabId: string;
    readonly requestId: string;
    readonly origin: string | null;
  } | null>(null);
  // While the sheet places a value, the page's taps go to it instead of clicking the page. The
  // sheet ends it, and its unmounting does too: a tab change, leaving the screen, the background.
  const [placeTap, setPlaceTap] = useState<Parameters<SignInPlaceMode>[0]>(null);
  const [placeMode] = useState<SignInPlaceMode>(
    () => (onTap: Parameters<SignInPlaceMode>[0]) => setPlaceTap(() => onTap),
  );
  const streamRef = useRef<PreviewStreamRef>(null);
  const heldControl = useRef<PreviewStreamHeldControl | null>(null);
  const { tabs, loaded } = useThreadServerBrowserTabs({ environmentId, threadId, enabled: true });
  const tab = tabs.find((entry) => entry.tabId === selectedTabId) ?? latestBrowserTab(tabs);
  const pdfUri =
    tab?.navStatus._tag === "Success" ? previewPdfAssetUrl(tab.navStatus.url, httpBaseUrl) : null;
  const tabId = tab?.tabId ?? null;
  if (tabId !== null && tabId !== selectedTabId) {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(tabId);
    setSignIn(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the focused route through the navigator once the thread has no browser tabs left
  useEffect(() => {
    if (focused && loaded && tabs.length === 0) onClose();
  }, [focused, loaded, tabs.length, onClose]);
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) Dialog.alert(resolveMessage(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(next);
    setSignIn(null);
    asking.current = null;
  };
  const live = (focused && foreground) || pictureInPicture.active;
  // Leaving the screen ends a sign-in, and its values with the sheet.
  const signInShown = focused && foreground;
  if (!signInShown && signIn !== null) setSignIn(null);

  const ready = streaming && canControl;
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  const login: PreviewStreamRef["login"] = (request) =>
    streamRef.current?.login(request) ?? Promise.resolve({ outcome: "notSent" });
  const asking = useRef<string | null>(null);
  // The Sign in open as of the last commit: one dropped by leaving the screen opens no alert
  // when its answer comes after coming back, as it can while picture in picture keeps the stream.
  const openRequest = useRef<string | null>(null);
  const openRequestId = signIn?.requestId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the open Sign in for late site answers; a layout effect, so it is set before an answer is read
  useLayoutEffect(() => {
    openRequest.current = openRequestId;
  }, [openRequestId]);
  // The tab on screen as of the last commit, which a site answer that comes late is checked
  // against: the old tab's stream answers connectionLost as it goes.
  const shownTab = useRef(tabId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the shown tab for late site answers; a layout effect, so it is set before an unmounting stream's answer is read
  useLayoutEffect(() => {
    shownTab.current = tabId;
  }, [tabId]);
  const openSignIn = (opening: string) => {
    const requestId = signInRequestId();
    asking.current = requestId;
    // Set here too: an answer that can't be sent comes before the sheet's commit.
    openRequest.current = requestId;
    setSignIn({ tabId: opening, requestId, origin: null });
    void login({ type: "loginSite", requestId }).then((result) => {
      // An answer to an earlier Sign in, or for a tab since left, opens nothing.
      if (asking.current !== requestId) return;
      asking.current = null;
      const origin = result.outcome === "site" ? pinnableSignInOrigin(result.origin) : null;
      setSignIn((current) => {
        if (current?.requestId !== requestId) return current;
        return origin === null ? null : { ...current, origin };
      });
      // Leaving the screen or the tab while it was asked drops the request, alert and all.
      if (origin !== null || shownTab.current !== opening || openRequest.current !== requestId)
        return;
      if (!navigation.isFocused() || !isAppForeground()) return;
      Dialog.alert(
        resolveMessage(msg("Can't sign in here")),
        result.outcome === "site"
          ? resolveMessage(
              msg("This page has no site to sign in to, as with a blank or sandboxed page."),
            )
          : result.outcome === "notInControl"
            ? resolveMessage(msg("Take control of the tab to fill."))
            : result.outcome === "notSent"
              ? resolveMessage(msg("The browser isn't connected, so nothing was sent."))
              : resolveMessage(
                  msg("The browser didn't answer. Take control of the tab and try again."),
                ),
      );
    });
  };
  const showPictureInPicture =
    // Android WebView cannot play video in picture in picture.
    Platform.OS === "ios" &&
    pictureInPicture.supported &&
    (pictureInPicture.active || pdfUri === null);

  return (
    // The route spans the Duo's rail, so the screen insets its own sides.
    <SafeAreaView
      edges={["left", "right"]}
      style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        key={tab ? `address:${tab.tabId}` : "address"}
        scrollsUnderBar={false}
        bar={{
          url: tab ? browserTabUrl(tab) : "",
          editable: ready,
          canGoBack: ready && (tab?.canGoBack ?? false),
          onClose,
          onBack: () => command({ type: "history", delta: -1 }),
          onReload: () => command({ type: "reload" }),
          onSubmit: (value) => {
            const url = normalizedOrNull(value);
            if (url === null)
              Dialog.alert(
                resolveMessage(msg("Could not open this address")),
                resolveMessage(msg("Enter an http or https URL.")),
              );
            else command({ type: "navigate", url });
          },
          trailing: (
            <>
              {showPictureInPicture ? (
                <ControlPill
                  icon={{
                    ios: pictureInPicture.active ? "pip.exit" : "pip.enter",
                    android: "visibility",
                  }}
                  accessibilityLabel={
                    pictureInPicture.active ? gt`Exit picture in picture` : gt`Picture in picture`
                  }
                  onPress={() => streamRef.current?.togglePictureInPicture()}
                />
              ) : null}
              {tabs.length > 1 ? (
                <Menu
                  accessible
                  accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  accessibilityRole="button"
                  actions={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, resolveMessage),
                    subtitle: browserTabUrl(entry),
                    state: entry.tabId === tabId ? "on" : "off",
                  }))}
                  onPressAction={({ nativeEvent }) => selectTab(nativeEvent.event)}
                >
                  <ControlPill
                    icon="square.on.square"
                    accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  />
                </Menu>
              ) : null}
              {tab ? (
                <BrowserTabMenu
                  environmentId={environmentId}
                  tab={tab}
                  streaming={streaming}
                  onPaste={ready ? () => streamRef.current?.paste() : undefined}
                  onSignIn={ready ? () => openSignIn(tab.tabId) : undefined}
                  onReleaseControl={
                    ready
                      ? () => {
                          heldControl.current = "released";
                          command({ type: "releaseControl" });
                        }
                      : undefined
                  }
                />
              ) : null}
            </>
          ),
        }}
      >
        {({ onScrollDirection }) =>
          tab ? (
            live ? (
              <View className="flex-1">
                <PreviewStreamWebView
                  key={`stream:${tab.tabId}`}
                  environmentId={environmentId}
                  threadId={threadId}
                  tabId={tab.tabId}
                  pdfUri={pdfUri}
                  ref={streamRef}
                  interactive
                  background={themeVariables["--color-sheet-solid"]}
                  onPictureInPicture={onPictureInPicture}
                  onStreamingChange={setStreaming}
                  onScrollDirection={onScrollDirection}
                  onPlaceTap={signIn?.tabId === tab.tabId && signInShown ? placeTap : null}
                  onControl={(control) => {
                    setCanControl(control?.controller === "you");
                    const next = retainPreviewStreamControl(
                      heldControl.current,
                      tab.tabId,
                      control,
                      Date.now(),
                    );
                    heldControl.current = next.held;
                    if (next.retake) command({ type: "takeControl" });
                  }}
                />
                {signIn?.tabId === tab.tabId && signIn.origin !== null && signInShown ? (
                  <SignInSheet
                    key={signIn.requestId}
                    origin={signIn.origin}
                    login={login}
                    ready={ready}
                    onPlaceMode={placeMode}
                    // A late answer to a closed sheet must not close the one opened since.
                    onClose={() => {
                      const closing = signIn;
                      setSignIn((current) => (current === closing ? null : current));
                    }}
                  />
                ) : null}
              </View>
            ) : (
              <View className="flex-1" />
            )
          ) : (
            <View className="flex-1 items-center justify-center">
              {focused && foreground ? (
                <AppActivityIndicator color={themeVariables["--color-icon"]} />
              ) : null}
            </View>
          )
        }
      </BrowserChrome>
    </SafeAreaView>
  );
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
