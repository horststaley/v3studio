import { createContext, use, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { View, type ScrollViewInstance, type ViewInstance } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

import { ScreenScrollView } from "./ScreenScrollView";
import { useBarInset } from "./useBarInset";

const ROOM_BELOW_TARGET = 8;

/** Keeps the target that has the cursor inside the part of the scroll view that shows. */
function createKeyboardReveal() {
  let scrollView: ScrollViewInstance | null = null;
  let target: ViewInstance | null = null;
  let barInset = 0;
  const reveal = () => {
    const frame = scrollView?.getNativeScrollRef();
    const content = scrollView?.getInnerViewRef();
    if (!frame || !content || target === null) return;
    const shown = target;
    frame.measureInWindow((_frameX, frameY, _frameWidth, frameHeight) =>
      shown.measureInWindow((_x, y, _width, height) => {
        const fromTop = y - frameY;
        if (fromTop >= barInset && fromTop + height + ROOM_BELOW_TARGET <= frameHeight) return;
        shown.measureLayout(content, (_left, contentY) =>
          scrollView?.scrollTo({
            y: Math.max(-barInset, contentY + height + ROOM_BELOW_TARGET - frameHeight),
            animated: true,
          }),
        );
      }),
    );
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
    /** The page has a new size, or its bar covers more or less of it. */
    layout: (nextBarInset: number) => {
      barInset = nextBarInset;
      reveal();
    },
    resize: (from: ViewInstance | null) => {
      if (target === from) reveal();
    },
  };
}

const KeyboardRevealContext = createContext<ReturnType<typeof createKeyboardReveal> | null>(null);

/**
 * A screen's scroll view that ends above the keyboard. It shrinks instead of taking a keyboard
 * inset (`automaticallyAdjustKeyboardInsets`), with which React Native leaves a short page
 * scrolled under its glass bar once the keyboard closes.
 */
export function KeyboardScrollView(
  props: Omit<ComponentProps<typeof ScreenScrollView>, "ref" | "onLayout">,
) {
  const [keyboardReveal] = useState(createKeyboardReveal);
  const barInset = useBarInset();
  return (
    <KeyboardRevealContext value={keyboardReveal}>
      <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
        <ScreenScrollView
          {...props}
          ref={(scrollView) => keyboardReveal.attach(scrollView)}
          onLayout={() => keyboardReveal.layout(barInset)}
          // A page at rest under a glass bar has a negative offset, which scrollTo else rounds up to 0.
          scrollToOverflowEnabled
        />
      </KeyboardAvoidingView>
    </KeyboardRevealContext>
  );
}

/** A field and the words under it, scrolled into view together while the field has the cursor. */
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
      onLayout={() => keyboardReveal?.resize(view.current)}
    >
      {props.children}
    </View>
  );
}
