import { texts } from "../texts/index.ts";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";

/** What an attachment is about: a card, by what names it, or a piece of code, by where it is. */
export type Subject =
  | { kind: "card"; type: string; name: string; place?: string }
  | { kind: "code"; path: string; line: number; endLine: number; text: string };
/** What the user attaches to what the IDE is told: a comment on the subject, or a request to explain or to analyze it. */
export type Attachment = { action: "comment" | "explain" | "analyze"; subject: Subject; comment?: string };

const text = texts.attachments;
const subjectOf = (subject: Subject) =>
  subject.kind === "card"
    ? text.card(subject.type, subject.name, subject.place)
    : text.code(subject.path, subject.line, subject.endLine);
/** What an attachment says in the context: what it is of, and what is wanted or said of it. */
export const describe = ({ action, subject, comment }: Attachment) =>
  [
    action === "comment"
      ? text.commentOn(subjectOf(subject), comment ?? "")
      : text.asked(
          text[action],
          subjectOf(subject),
          action === "analyze"
            ? texts.engine.analyzeRequest
            : subject.kind === "card"
              ? texts.engine.explainRequest
              : text.explainCode,
        ),
    ...(subject.kind === "code" ? [text.snippet(subject.text)] : []),
  ].join("\n");

/** What an attachment is, in a line, for the list of those that wait. */
export const summarize = ({ action, subject }: Attachment) => text.entry(text[action], subjectOf(subject));

/**
 * What the page tells the host as the context of the next turn of the conversation. Each update overwrites the one
 * before, so each is the whole of it: what the changes panel told of the selection, and every attachment that waits.
 */
export function contextView(app: App, report: (message: string, error?: boolean) => void) {
  let attachments: Attachment[] = [];
  let selection: { text: string; structured: Record<string, unknown> } | undefined;
  let published = false;
  const listeners = new Set<() => void>();

  const taken = () => app.getHostCapabilities()?.updateModelContext;
  /** Whether the host takes any kind of context that the page gives. */
  const available = () => !!(taken()?.text || taken()?.structuredContent);

  /** Tell the host the whole context, in the kinds of content that it takes. */
  async function publish() {
    const kinds = taken();
    if (!kinds || !(kinds.text || kinds.structuredContent) || (!published && !selection && !attachments.length)) {
      return;
    }
    const content: ContentBlock[] = [
      ...(selection ? [{ type: "text" as const, text: selection.text }] : []),
      ...(attachments.length
        ? [
            {
              type: "text" as const,
              text: [text.header(attachments.length), ...attachments.map(describe)].join("\n\n"),
            },
          ]
        : []),
    ];
    const structured = { ...selection?.structured, ...(attachments.length ? { attachments } : {}) };
    published = true;
    await app.updateModelContext({
      ...(kinds.text ? { content } : {}),
      ...(kinds.structuredContent ? { structuredContent: structured } : {}),
    });
  }
  /** The change is told to the host, and the page tells what happened when the host did not take it. */
  async function change(update: () => void) {
    update();
    listeners.forEach((listener) => listener());
    try {
      await publish();
    } catch (error) {
      report(text.notTold(error instanceof Error ? error.message : String(error)), true);
    }
  }

  return {
    available,
    list: () => attachments,
    onChange: (listener: () => void) => void listeners.add(listener),
    add: (attachment: Attachment) => change(() => void (attachments = [...attachments, attachment])),
    remove: (index: number) => change(() => void (attachments = attachments.filter((_, i) => i !== index))),
    clear: () => change(() => void (attachments = [])),
    /** What the changes panel tells of the selection; a host that does not take it rejects, and the panel says so. */
    select: (value: { text: string; structured: Record<string, unknown> }) => {
      selection = value;
      return publish();
    },
  };
}
