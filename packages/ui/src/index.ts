"use client";
/**
 * @discvault/ui: the DiscVault design system ("Pieces" with Drive's habits).
 * Client-only React: no Next, no fetch, no Tauri. Import the stylesheet once in the app:
 *   import "@discvault/ui/styles.css";
 */

export { DvRoot, Portal, useLayer, type DvRootProps, type Theme } from "./components/Root";
export { Icon, type IconProps } from "./components/Icon";
export { iconNames, iconPaths, type IconName } from "./icons";
export { Kbd, KeyHint, type KeyHintProps } from "./components/Kbd";
export { Spinner } from "./components/Spinner";
export { DiscMark, type DiscMarkProps } from "./components/DiscMark";
export { DitherArt, type DitherArtProps } from "./components/DitherArt";
export { Button, IconButton, type ButtonProps, type ButtonSize, type ButtonVariant, type IconButtonProps } from "./components/Button";
export { Tooltip, TooltipBubble, type TooltipProps } from "./components/Tooltip";
export {
  ContextMenu,
  MenuButton,
  MenuList,
  MenuPopup,
  type ContextMenuProps,
  type MenuAnchor,
  type MenuButtonProps,
  type MenuCloseReason,
  type MenuEntry,
  type MenuItemEntry,
  type MenuListProps,
  type MenuPopupProps,
} from "./components/Menu";
export { Dialog, DialogSurface, type DialogProps, type DialogSize, type DialogSurfaceProps } from "./components/Dialog";
export { ToastProvider, ToastView, useToast, type ToastOptions, type ToastViewProps } from "./components/Toast";
export {
  Checkbox,
  SearchField,
  SearchTrigger,
  SegmentedControl,
  Stepper,
  Switch,
  TextField,
  type CheckboxProps,
  type SearchFieldProps,
  type SegmentedControlProps,
  type SegmentOption,
  type StepperProps,
  type SwitchProps,
  type TextFieldProps,
} from "./components/Controls";
export { Breadcrumbs, type BreadcrumbsHandle, type BreadcrumbsProps, type Crumb } from "./components/Breadcrumbs";
export { Tree, type TreeNode, type TreeProps } from "./components/Tree";
export { FileList, type FileColumn, type FileCollectionProps, type FileListProps, nameTail, type RowAction } from "./components/FileList";
export { FileGrid, type FileGridProps } from "./components/FileGrid";
export { SelectionBar, type SelectionAction, type SelectionBarProps } from "./components/SelectionBar";
export { PiecesStrip, type PiecesStripProps } from "./components/PiecesStrip";
export { ProgressBar, type ProgressBarProps } from "./components/ProgressBar";
export {
  EmptyState,
  Skeleton,
  SkeletonRows,
  StatusPill,
  type ConnectionStatus,
  type EmptyStateProps,
  type SkeletonColumn,
  type SkeletonProps,
  type SkeletonRowsProps,
  type StatusPillProps,
} from "./components/Feedback";
export { Avatar, AvatarStack, Badge, colorFor, type AvatarProps, type AvatarStackProps, type BadgeProps } from "./components/People";

export { useHotkey } from "./hooks/useHotkey";
export { useSelectionModel } from "./hooks/useSelectionModel";
export { reduceSelection, emptySelection, type SelectionAction as SelectionChange, type SelectionState } from "./lib/selection";
export {
  kindOf,
  kindIcon,
  piecesFor,
  sortItems,
  summarize,
  type FileItem,
  type FileKind,
  type Person,
  type PieceState,
  type SortKey,
  type SortState,
} from "./lib/files";
export { PIECE_BYTES, formatCount, formatDate, formatSize, initials, naturalCompare, piecesOf, plural } from "./lib/format";
export { ariaKeys, matchKeys, splitKeys } from "./lib/keys";
export { cx } from "./lib/cx";
export { DISC_STANDARD, discPieces, liftedDots, pixelCells, pixelMark, type DiscGeometry } from "./brand/disc";
export { ditherCells, ditherTone, type DitherOptions } from "./brand/dither";
export { durations, palette, spaceScale, vars } from "./tokens/tokens";
