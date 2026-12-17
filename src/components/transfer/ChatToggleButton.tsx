import { MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";

interface ChatToggleButtonProps {
  onClick: () => void;
  /** Unread count shown as a badge; hidden when 0 or panel open. */
  unreadCount: number;
  disabled?: boolean;
  className?: string;
}

/**
 * Header-slot button that opens the chat panel. Matches the ClipboardSendButton
 * icon variant's visual weight so the header stays coherent.
 */
export function ChatToggleButton({
  onClick,
  unreadCount,
  disabled,
  className,
}: ChatToggleButtonProps) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={
        unreadCount > 0
          ? `Open chat (${unreadCount} unread)`
          : "Open chat"
      }
      title="Chat"
      className={cn(
        "relative h-8 w-8 flex items-center justify-center rounded-md",
        "text-muted-foreground hover:text-foreground hover:bg-accent",
        "transition-colors duration-150",
        "disabled:opacity-40 disabled:pointer-events-none",
        className,
      )}
    >
      <MessageCircle className="h-4 w-4" />
      {unreadCount > 0 && (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1",
            "flex items-center justify-center rounded-full",
            "bg-primary text-primary-foreground text-[9px] font-bold",
            "shadow-sm animate-in zoom-in-50 duration-150",
          )}
        >
          {unreadCount > 9 ? "9+" : unreadCount}
        </span>
      )}
    </button>
  );
}
