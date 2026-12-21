import { mergeProps } from "@base-ui/react/merge-props"
import { useRender } from "@base-ui/react/use-render"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

// Status variants share one shape: a tinted background with text in the same color.
const badgeVariants = cva(
  "inline-flex h-6 w-fit shrink-0 items-center justify-center gap-1 rounded-full border border-transparent px-2.5 text-body font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        muted: "bg-muted text-foreground",
        outline: "border-border text-foreground",
        destructive:
          "bg-destructive/10 text-destructive dark:bg-destructive/20",
        success: "bg-success/10 text-success dark:bg-success/20",
        warning: "bg-warning/10 text-warning dark:bg-warning/20",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  render,
  ...props
}: useRender.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(
      {
        className: cn(badgeVariants({ variant }), className),
      },
      props
    ),
    render,
    state: {
      slot: "badge",
      variant,
    },
  })
}

// A number of things waiting, such as unread messages: round for one digit,
// 99+ past two. The same one wherever the count shows, so the page's header
// and a row in a list read alike. quiet is the plain number, for what waits
// but does not ask for the reader.
function CountBadge({
  count,
  quiet = false,
  className,
  ...props
}: Omit<useRender.ComponentProps<"span">, "children"> & {
  count: number
  quiet?: boolean
}) {
  return (
    <Badge
      data-slot="count-badge"
      className={cn(
        "min-w-6 px-2 tabular-nums",
        quiet && "bg-transparent text-muted-foreground",
        className
      )}
      {...props}
    >
      {count > 99 ? "99+" : count}
    </Badge>
  )
}

export { Badge, badgeVariants, CountBadge }
