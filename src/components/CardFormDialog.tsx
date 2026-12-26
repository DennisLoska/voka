import { createEffect, createMemo, createSignal, Show, untrack, type JSX } from "solid-js";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Textarea,
  toast,
  type SelectOption,
} from "@pelen/kit/ui";
import {
  createCard,
  updateCard,
  type CardDTO,
  type DiagramType,
  type DomainDTO,
} from "../lib/api.ts";
import { DiagramView } from "./DiagramView.tsx";

export interface CardFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  domains: readonly DomainDTO[];
  initialCard?: CardDTO | null;
  defaultDomainSlug?: string;
  onSaved: (saved: CardDTO) => void;
}

const DIAGRAM_TYPE_OPTIONS: SelectOption[] = [
  { value: "none", label: "None" },
  { value: "svg", label: "Inline SVG diagram" },
  { value: "ascii", label: "ASCII diagram" },
  { value: "image", label: "Image URL" },
];

export function CardFormDialog(props: CardFormDialogProps): JSX.Element {
  const [domainSlug, setDomainSlug] = createSignal("");
  const [term, setTerm] = createSignal("");
  const [shortDefinition, setShortDefinition] = createSignal("");
  const [paraphraseTrigger, setParaphraseTrigger] = createSignal("");
  const [example, setExample] = createSignal("");
  const [diagramType, setDiagramType] = createSignal<DiagramType>("none");
  const [diagramContent, setDiagramContent] = createSignal("");
  const [sourceSignal, setSourceSignal] = createSignal("");
  const [tagsText, setTagsText] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [formError, setFormError] = createSignal<string | null>(null);

  const isEdit = () => Boolean(props.initialCard);

  const domainOptions = createMemo<SelectOption[]>(() =>
    props.domains.map((d) => ({ value: d.slug, label: d.name })),
  );

  // Hydrate form only when dialog opens or target card changes (do not wipe on domains refresh).
  createEffect(() => {
    const isOpen = props.open;
    const card = props.initialCard;
    if (!isOpen) return;
    setFormError(null);
    if (card) {
      setDomainSlug(card.domainSlug);
      setTerm(card.term);
      setShortDefinition(card.shortDefinition);
      setParaphraseTrigger(card.paraphraseTrigger);
      setExample(card.example);
      setDiagramType(card.diagramType);
      setDiagramContent(card.diagramContent);
      setSourceSignal(card.sourceSignal);
      setTagsText(card.tags.join(", "));
    } else {
      const initialDomain = untrack(() => props.defaultDomainSlug || props.domains[0]?.slug || "");
      setDomainSlug(initialDomain);
      setTerm("");
      setShortDefinition("");
      setParaphraseTrigger("");
      setExample("");
      setDiagramType("none");
      setDiagramContent("");
      setSourceSignal("");
      setTagsText("");
    }
  });

  // Backfill default domain in Add mode only if domains finish loading while domainSlug is still empty.
  createEffect(() => {
    if (props.open && !props.initialCard && !domainSlug() && props.domains.length > 0) {
      setDomainSlug(props.defaultDomainSlug || props.domains[0].slug);
    }
  });

  const handleSubmit = async (event: Event) => {
    event.preventDefault();
    if (saving()) return;
    setFormError(null);

    const trimmedTerm = term().trim();
    const trimmedDef = shortDefinition().trim();
    const selectedDomain = domainSlug().trim();

    if (!selectedDomain) {
      setFormError("Please select a domain.");
      return;
    }
    if (!trimmedTerm) {
      setFormError("Term is required.");
      return;
    }
    if (!trimmedDef) {
      setFormError("Short definition is required.");
      return;
    }

    const tags = tagsText()
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const payload = {
      domainSlug: selectedDomain,
      term: trimmedTerm,
      shortDefinition: trimmedDef,
      paraphraseTrigger: paraphraseTrigger().trim(),
      example: example().trim(),
      diagramType: diagramType(),
      diagramContent:
        diagramType() === "none"
          ? ""
          : diagramType() === "ascii"
            ? diagramContent()
            : diagramContent().trim(),
      sourceSignal: sourceSignal().trim(),
      tags,
    };

    setSaving(true);
    try {
      const saved = props.initialCard
        ? await updateCard(props.initialCard.id, payload)
        : await createCard(payload);
      toast({
        title: props.initialCard ? "Card updated" : "Card added",
        description: saved.term,
        variant: "success",
      });
      props.onSaved(saved);
      props.onOpenChange(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save card.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent class="max-h-[90dvh] w-[min(94vw,40rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit() ? "Edit Card" : "Add Flashcard"}</DialogTitle>
          <DialogDescription>
            {isEdit()
              ? "Update this card's definition, cue, example, or diagram without losing FSRS history."
              : "Create a new vocabulary or concept flashcard for spaced repetition."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} class="mt-4 flex flex-col gap-4">
          <Show when={formError()}>
            {(msg) => (
              <p
                role="alert"
                class="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {msg()}
              </p>
            )}
          </Show>

          <div class="grid gap-4 sm:grid-cols-2">
            <Select
              label="Domain"
              value={domainSlug()}
              onChange={setDomainSlug}
              options={domainOptions()}
              placeholder="Choose a domain"
            />

            <Field label="Term">
              {(field) => (
                <Input
                  id={field.id}
                  aria-describedby={field.describedBy}
                  placeholder="e.g. Backpressure"
                  value={term()}
                  onInput={(e) => setTerm(e.currentTarget.value)}
                  required
                />
              )}
            </Field>
          </div>

          <Field label="Short definition">
            {(field) => (
              <Textarea
                id={field.id}
                aria-describedby={field.describedBy}
                rows={3}
                placeholder="Concise, clear explanation of the concept."
                value={shortDefinition()}
                onInput={(e) => setShortDefinition(e.currentTarget.value)}
                required
              />
            )}
          </Field>

          <Field
            label="When you reach for this word (Paraphrase trigger)"
            description="Used as the prompt in Trigger -> Term recall mode."
          >
            {(field) => (
              <Textarea
                id={field.id}
                aria-describedby={field.describedBy}
                rows={2}
                placeholder="When you mean 'the worker cannot keep up so it slows the producer down'"
                value={paraphraseTrigger()}
                onInput={(e) => setParaphraseTrigger(e.currentTarget.value)}
              />
            )}
          </Field>

          <Field label="Real-world example">
            {(field) => (
              <Textarea
                id={field.id}
                aria-describedby={field.describedBy}
                rows={2}
                placeholder="Concrete example showing the concept in action."
                value={example()}
                onInput={(e) => setExample(e.currentTarget.value)}
              />
            )}
          </Field>

          <div class="grid gap-4 sm:grid-cols-2">
            <Select
              label="Diagram type"
              value={diagramType()}
              onChange={(val) => setDiagramType(val as DiagramType)}
              options={DIAGRAM_TYPE_OPTIONS}
            />

            <Field label="Source signal">
              {(field) => (
                <Input
                  id={field.id}
                  aria-describedby={field.describedBy}
                  placeholder="e.g. DDIA Ch. 9"
                  value={sourceSignal()}
                  onInput={(e) => setSourceSignal(e.currentTarget.value)}
                />
              )}
            </Field>
          </div>

          <Show when={diagramType() !== "none"}>
            <Field
              label={
                diagramType() === "svg"
                  ? "SVG markup"
                  : diagramType() === "ascii"
                    ? "ASCII diagram"
                    : "Image URL"
              }
              description={
                diagramType() === "svg"
                  ? "Use currentColor for strokes/fills so it adapts to all themes."
                  : undefined
              }
            >
              {(field) => (
                <Textarea
                  id={field.id}
                  aria-describedby={field.describedBy}
                  rows={diagramType() === "image" ? 2 : 5}
                  class="font-mono text-xs"
                  placeholder={
                    diagramType() === "svg"
                      ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120">...</svg>'
                      : diagramType() === "ascii"
                        ? "[Producer] ---> [Queue] ---> [Consumer]"
                        : "https://example.com/diagram.png"
                  }
                  value={diagramContent()}
                  onInput={(e) => setDiagramContent(e.currentTarget.value)}
                />
              )}
            </Field>

            <Show when={diagramContent().trim().length > 0}>
              <div class="space-y-1.5">
                <p class="text-xs font-medium text-muted-foreground">Diagram preview</p>
                <DiagramView
                  type={diagramType()}
                  content={diagramContent()}
                  alt={term() || "Diagram preview"}
                />
              </div>
            </Show>
          </Show>

          <Field label="Tags" description="Comma-separated keywords (e.g. ddia, concurrency, sql).">
            {(field) => (
              <Input
                id={field.id}
                aria-describedby={field.describedBy}
                placeholder="ddia, distributed-systems"
                value={tagsText()}
                onInput={(e) => setTagsText(e.currentTarget.value)}
              />
            )}
          </Field>

          <DialogFooter class="mt-2">
            <Button
              variant="outline"
              type="button"
              onClick={() => props.onOpenChange(false)}
              disabled={saving()}
            >
              Cancel
            </Button>
            <Button type="submit" loading={saving()}>
              {isEdit() ? "Save Changes" : "Create Card"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
