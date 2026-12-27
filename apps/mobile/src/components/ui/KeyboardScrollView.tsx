import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Keyboard, View, type ScrollViewInstance, type ViewInstance } from "react-native";

import { ScreenScrollView } from "./ScreenScrollView";

const ROOM_ABOVE_KEYBOARD = 8;

/** Keeps the target that has the cursor above the keyboard. */
function createKeyboardReveal() {
  let scrollView: ScrollViewInstance | null = null;
  let target: ViewInstance | null = null;
  let keyboardTop: number | null = null;
  const reveal = () => {
    const frame = scrollView?.getNativeScrollRef();
    const content = scrollView?.getInnerViewRef();
    if (!frame || !content || target === null || keyboardTop === null) return;
    const top = keyboardTop - ROOM_ABOVE_KEYBOARD;
    const shown = target;
    shown.measureInWindow((_x, y, _width, height) => {
      if (y + height <= top) return;
      frame.measureInWindow((_frameX, frameY) =>
        shown.measureLayout(content, (_left, contentY) =>
          scrollView?.scrollTo({ y: contentY + height - (top - frameY), animated: true }),
        ),
      );
    });
  };
  return {
    attach: (next: ScrollViewInstance | null) => {
      scrollView = next;
    },
    focus: (next: ViewInstance | null) => {
      target = next;
      reveal();
    },
    blur: (from: ViewInstance | null) => {
      if (target === from) target = null;
    },
    layout: (from: ViewInstance | null) => {
      if (target === from) reveal();
    },
    listen: () => {
      const show = Keyboard.addListener("keyboardWillShow", (event) => {
        keyboardTop = event.endCoordinates.screenY;
        reveal();
      });
      const hide = Keyboard.addListener("keyboardWillHide", () => {
        keyboardTop = null;
      });
      return () => {
        show.remove();
        hide.remove();
      };
    },
  };
}

const KeyboardRevealContext = createContext<ReturnType<typeof createKeyboardReveal> | null>(null);

/** A screen's scroll view that makes room for the keyboard while a field in it is typed in. */
export function KeyboardScrollView(props: Omit<ComponentProps<typeof ScreenScrollView>, "ref">) {
  const [keyboardReveal] = useState(createKeyboardReveal);
  // Before paint: a field that takes the cursor as it mounts brings the keyboard at once.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native keyboard's frame comes only as events
  useLayoutEffect(() => keyboardReveal.listen(), [keyboardReveal]);
  return (
    <KeyboardRevealContext value={keyboardReveal}>
      <ScreenScrollView
        {...props}
        ref={(scrollView) => keyboardReveal.attach(scrollView)}
        automaticallyAdjustKeyboardInsets
      />
    </KeyboardRevealContext>
  );
}

/** iOS scrolls to the cursor alone: a field and the words under it, in here, are scrolled to whole. */
export function KeyboardScrollTarget(props: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const keyboardReveal = use(KeyboardRevealContext);
  const view = useRef<ViewInstance>(null);
  return (
    <View
      ref={view}
      className={props.className}
      onFocus={() => keyboardReveal?.focus(view.current)}
      onBlur={() => keyboardReveal?.blur(view.current)}
      onLayout={() => keyboardReveal?.layout(view.current)}
    >
      {props.children}
    </View>
  );
}
