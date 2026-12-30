import { reasonOf } from "../reason.ts";
import { texts } from "../texts/index.ts";
import type { BlueprintData } from "./blueprint-data.ts";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";

/** What the menu is opened on: a knot of the graph, by its id, or the code that is selected in the preview of the knot that is shown. */
export type Subject =
  | { kind: "knot"; id: string }
  | { kind: "code"; path: string; line: number; endLine: number; text: string };
/** What the user says in the chat from the graph, of what the menu was opened on: a question is as they wrote it, and may be empty. */
export type Said = { target: Subject } & ({ action: "ask"; question: string } | { action: "explain" | "narrate" });

type Knots = BlueprintData["N"];

/** A knot as its type, its name and its place, by which the chat finds it in the graph that it reads. */
const named = ({ type, name, source }: Knots[string]) =>
  texts.attachments.knot(type, name, source && `${source.path}:${source.line}`);

/** What the chat is asked: the name of what it is of, the word that says what is asked, when anything is, and the whole request. */
export type Ask = { name: string; word: string | undefined; request: string };

/** What the chat is asked, by the graph as it is drawn: nothing when what it is of is gone from it. */
export function askOf(said: Said, knots: Knots): Ask | undefined {
  const { action, target } = said;
  const question = said.action === "ask" ? said.question : "";
  const ask = (name: string, subject: string): Ask => ({
    name,
    word: action === "ask" && !question ? undefined : texts.attachments[action],
    request: texts.attachments.words[action](subject, question),
  });
  if (target.kind === "knot") {
    const knot = knots[target.id];
    return knot && ask(knot.name, named(knot));
  }
  const { path, line, endLine, text } = target;
  return ask(path.slice(path.lastIndexOf("/") + 1), texts.attachments.code(path, line, endLine, text));
}

/** The request as a file that goes with the word of the user, for a host that takes files, and else as the text of the message. */
const contentOf = ({ name, word, request }: Ask, files: boolean): ContentBlock[] =>
  files
    ? [
        ...(word ? [{ type: "text" as const, text: word }] : []),
        {
          type: "resource",
          resource: {
            uri: `openknot-studio://chat/${encodeURIComponent(name)}.md`,
            mimeType: "text/markdown",
            text: request,
          },
        },
      ]
    : [{ type: "text", text: request }];

/** The chat of the host, as the page reaches it: what is said in it is the user's, and what is selected is told with what they say next. */
export function hostChat(app: App, report: (message: string, error?: boolean) => void) {
  let selected: string | undefined;
  return {
    /** Whether the host takes a message of the page for the chat. */
    listens: () => !!app.getHostCapabilities()?.message,
    async say(ask: Ask) {
      try {
        const files = !!app.getHostCapabilities()?.message?.resource;
        const result = await app.sendMessage({ role: "user", content: contentOf(ask, files) });
        report(result.isError ? texts.problems.notSaid : "", !!result.isError);
      } catch (error) {
        report(texts.problems.notSaidBecause(reasonOf(error)), true);
      }
    },
    /** The knot that is open, which is what "this" is in what the user says next. A host that takes no context is not told. */
    select(knot: Knots[string] | undefined) {
      const text = knot && texts.attachments.selected(named(knot));
      if (text === selected || !app.getHostCapabilities()?.updateModelContext) {
        return;
      }
      selected = text;
      // What is selected is a help to the chat: a host that refuses it takes nothing from the page.
      app.updateModelContext({ content: text ? [{ type: "text", text }] : [] }).catch(() => {});
    },
  };
}
