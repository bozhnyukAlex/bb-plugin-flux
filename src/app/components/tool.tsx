import { Button } from "./ui/button";
import { Icon, type IconName } from "./ui/icon";

export function Tool({
  icon,
  title,
  action,
  pressed,
  disabled,
}: {
  icon: IconName;
  title: string;
  action: () => void;
  pressed?: boolean;
  disabled?: boolean;
}) {
  return (
    <span title={title}>
      <Button
        aria-label={title}
        aria-pressed={pressed}
        disabled={disabled}
        size="icon"
        variant="ghost"
        onClick={action}
      >
        <Icon name={icon} />
      </Button>
    </span>
  );
}
