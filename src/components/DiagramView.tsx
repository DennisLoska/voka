import { createEffect, createMemo, createSignal, Match, Show, Switch, type JSX } from "solid-js";
import { cn, IconImage } from "@pelen/kit/ui";
import type { DiagramType } from "../lib/api.ts";
import { safeImageUrl, sanitizeSvg } from "../lib/svg-sanitize.ts";

export interface DiagramViewProps {
  type: DiagramType;
  content: string;
  alt?: string;
  class?: string;
}

export function DiagramView(props: DiagramViewProps): JSX.Element {
  const [imgFailed, setImgFailed] = createSignal(false);

  // Reset image load error state when the diagram source changes.
  createEffect(() => {
    void props.type;
    void props.content;
    setImgFailed(false);
  });

  const sanitizedSvg = createMemo(() => {
    if (props.type !== "svg") return "";
    return sanitizeSvg(props.content);
  });

  const validatedImgUrl = createMemo(() => {
    if (props.type !== "image") return null;
    return safeImageUrl(props.content);
  });

  const hasRenderableContent = createMemo(() => {
    if (props.type === "svg") return sanitizedSvg().length > 0;
    if (props.type === "ascii") return props.content.trim().length > 0;
    if (props.type === "image") return validatedImgUrl() !== null;
    return false;
  });

  return (
    <Show when={hasRenderableContent()}>
      <div
        class={cn(
          "w-full min-w-0 overflow-hidden rounded-lg border border-border/75 bg-muted/35 p-2.5 sm:p-3",
          props.class,
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <Switch>
          <Match when={props.type === "svg" && sanitizedSvg().length > 0}>
            <div
              class="voca-diagram-svg w-full min-w-0 text-foreground"
              role="img"
              aria-label={props.alt ? `${props.alt} diagram` : "Concept diagram"}
              innerHTML={sanitizedSvg()}
            />
          </Match>

          <Match when={props.type === "ascii"}>
            <pre class="m-0 max-w-full overflow-x-auto font-mono text-[11px] leading-relaxed text-foreground sm:text-xs">
              <code>{props.content}</code>
            </pre>
          </Match>

          <Match when={props.type === "image" && validatedImgUrl()}>
            {(url) => (
              <Show
                when={!imgFailed()}
                fallback={
                  <div class="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
                    <IconImage size={16} />
                    <span>Image diagram unavailable</span>
                  </div>
                }
              >
                <img
                  src={url()}
                  alt={props.alt ? `${props.alt} diagram` : "Concept diagram"}
                  loading="lazy"
                  class="mx-auto max-h-64 max-w-full rounded-md object-contain"
                  onError={() => setImgFailed(true)}
                />
              </Show>
            )}
          </Match>
        </Switch>
      </div>
    </Show>
  );
}
