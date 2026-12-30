import type { MarkdownImagePlacement } from "react-native-enriched-markdown";

export interface NativeMarkdownTextStyle {
  readonly selectionColor?: string;
  readonly selectionHandleColor?: string;
  readonly color: string;
  readonly strongColor: string;
  readonly mutedColor: string;
  readonly linkColor: string;
  readonly inlineCodeColor: string;
  readonly codeColor: string;
  readonly codeBackgroundColor: string;
  readonly codeBlockBackgroundColor: string;
  readonly fileTextColor: string;
  readonly quoteMarkerColor: string;
  readonly dividerColor: string;
  readonly contextChipBorderColor?: string;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontFamily: string;
  readonly headingFontFamily: string;
  readonly boldFontFamily: string;
  readonly monoFontFamily: string;
  readonly headingFontSizes?: ReadonlyArray<number>;
}

export interface SelectableMarkdownSkill {
  readonly name: string;
  readonly displayName?: string | null;
  readonly path?: string;
}

export interface SelectableMarkdownModel {
  readonly source: string;
  readonly label: string;
  readonly providerLabel: string;
  readonly driver: string;
  readonly iconUrl?: string | undefined;
}

export interface MarkdownImageRequest {
  readonly href: string;
  readonly alt: string | null;
  readonly title: string | null;
  /** Where the image sits; "root", "blockquote" and "admonition" images are blocks. */
  readonly placement?: MarkdownImagePlacement;
}

/** Host apps resolve workspace-relative images. Return null to retain Enriched's native media rendering. */
export type MarkdownImageRenderer = (image: MarkdownImageRequest) => import("react").ReactNode;

export type MarkdownImageSourceResolver = (
  image: MarkdownImageRequest,
) =>
  | { uri: string; headers?: Record<string, string> }
  | null
  | Promise<{ uri: string; headers?: Record<string, string> } | null>;

export interface MarkdownFileContextMenuAction {
  readonly id: string;
  readonly title: string;
  readonly disabled?: boolean;
}

export interface MarkdownFileContextMenu {
  readonly title?: string;
  readonly actions: ReadonlyArray<MarkdownFileContextMenuAction>;
}

export interface MarkdownLinkCustomization {
  readonly iconTintColor?: string;
  readonly color?: string;
  readonly label?: string;
  readonly icon?: import("react-native").ImageSourcePropType;
  readonly chip?: { readonly accent?: string; readonly tintsIcon: boolean };
}

export interface SelectableMarkdownTextProps {
  readonly markdown: string;
  readonly userMessage?: boolean;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly models?: ReadonlyArray<SelectableMarkdownModel>;
  readonly preserveSoftBreaks?: boolean;
  /** `text` fences start with their lines wrapped, where all of their words must show. */
  readonly wrapTextFences?: boolean;
  readonly onLinkPress?: (href: string) => void;
  readonly onCiteText?: (text: string) => void;
  readonly onCopyThought?: () => void;
  /** Adds Read from here to the selection menu; `start` is where it starts in its block. */
  readonly onReadFromSelection?: (selection: {
    readonly text: string;
    readonly start: number;
  }) => void;
  readonly fileContextMenu?: (href: string) => MarkdownFileContextMenu | undefined;
  readonly onFileContextMenuAction?: (href: string, actionId: string) => void;
  readonly linkCustomization?: (href: string) => MarkdownLinkCustomization | undefined;
  readonly contextClipboardFragment?: string;
  readonly renderImage?: MarkdownImageRenderer;
  /**
   * Image blocks `renderImage` fetches through the user's server, which no other site sees, so
   * they skip the remote image gate. `renderImage` must hold back its own direct fallback.
   */
  readonly serverFetchesImage?: (href: string) => boolean;
  readonly fileEmbedLabel?: (href: string, standalone: boolean) => string | null;
  /** `false` where the host opens no files: paths and links to files keep their text as written. */
  readonly localFileLinks?: boolean;
  /** The host's `windowsDrivePaths` capability; `false` leaves inline `C:\x` as code. */
  readonly windowsDrivePaths?: boolean;
  readonly resolveImageSource?: MarkdownImageSourceResolver;
  readonly onImagePress?: (href: string) => void;
  /**
   * Makes task checkboxes tappable. The renderer ticks the box itself; `index` counts checkboxes
   * in document order and `checked` is the new state.
   */
  readonly onTaskListItemPress?: (event: {
    readonly index: number;
    readonly checked: boolean;
    readonly text: string;
  }) => void;
  /** A tap on plain text; links, images, checkboxes, and table cells keep their taps. */
  readonly onTextPress?: (event: import("react-native-enriched-markdown").TextPressEvent) => void;
  /** Ranges of the text the view shows, painted behind it; see `onRenderedTextChange`. */
  readonly highlights?: ReadonlyArray<import("react-native-enriched-markdown").TextHighlight>;
  readonly onRenderedTextChange?: (
    event: import("react-native-enriched-markdown").RenderedTextChangeEvent,
  ) => void;
  readonly onHighlightLayout?: (
    event: import("react-native-enriched-markdown").HighlightLayoutEvent,
  ) => void;
  readonly marginTop?: number;
  readonly marginBottom?: number;
  readonly writingDirection?: "ltr" | "rtl";
  readonly textAlign?: "left" | "right";
}
