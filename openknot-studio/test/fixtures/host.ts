import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiMessageRequest,
  McpUiMessageResult,
  McpUiRequestDisplayModeRequest,
  McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

declare global {
  /** Provided by the test process; its result or rejection is the host's answer to ui/message. */
  function receiveLink(url: string): Promise<{ isError?: boolean }>;
  /** Provided by a test that wants to know of the calls of a tool that the page cancelled, by the name of the tool. */
  var receiveCancel: ((name: string) => Promise<void> | void) | undefined;
  function receiveMessage(params: McpUiMessageRequest["params"]): Promise<McpUiMessageResult>;
  function receiveContext(params: McpUiUpdateModelContextRequest["params"]): Promise<void>;
  function receiveDisplayMode(mode: McpUiRequestDisplayModeRequest["params"]["mode"]): Promise<void>;
  function receiveTool(params: {
    name: string;
    arguments?: Record<string, unknown> | undefined;
  }): Promise<CallToolResult>;
  var openStudio: (
    html: string,
    result: CallToolResult | undefined,
    hostContext: McpUiHostContext,
    capabilities: McpUiHostCapabilities,
    name?: string,
  ) => Promise<void>;
  /** The result of the tool, for a host that did not send it when the page connected. */
  var sendToolResult: (result: CallToolResult) => Promise<void>;
  var cancelTool: (reason: string) => Promise<void>;
  /** The host takes the page away: it asks the page to tear down and waits for its answer. */
  var teardownStudio: () => Promise<void>;
  var changeHostContext: (hostContext: McpUiHostContext) => Promise<void> | void;
}

/** The policy the MCP Apps specification gives a resource that declares no domains. */
const contentSecurityPolicy =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; media-src 'self' data:; connect-src 'none'";

const policy = `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">`;

globalThis.openStudio = async (html, result, hostContext, capabilities, name = "test-host") => {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.style.cssText = "width: 100%; height: 600px; border: 0";
  document.body.append(frame);

  const bridge = new AppBridge(null, { name, version: "0.0.0" }, capabilities, { hostContext });
  bridge.onopenlink = ({ url }) => receiveLink(url);
  bridge.onmessage = (params) => receiveMessage(params);
  bridge.onupdatemodelcontext = async (params) => {
    await receiveContext(params);
    return {};
  };
  bridge.onrequestdisplaymode = async ({ mode }) => {
    await receiveDisplayMode(mode);
    // A host that grants a mode tells the page that its context changed.
    void bridge.sendHostContextChange({ displayMode: mode });
    return { mode };
  };
  bridge.oncalltool = (params, extra) => {
    // The page cancels a call that it does not wait for any more: a test that wants to know exposes `receiveCancel`.
    extra.signal.addEventListener("abort", () => {
      if (typeof receiveCancel === "function") {
        void receiveCancel(params.name);
      }
    });
    return receiveTool(params);
  };
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: {} });
    if (result) {
      await bridge.sendToolResult(result);
    }
  };
  globalThis.sendToolResult = (result) => bridge.sendToolResult(result);
  globalThis.cancelTool = (reason) => bridge.sendToolCancelled({ reason });
  globalThis.teardownStudio = async () => {
    await bridge.teardownResource({});
  };
  globalThis.changeHostContext = (change) => bridge.sendHostContextChange(change);

  const view = frame.contentWindow!;
  await bridge.connect(new PostMessageTransport(view, view));
  frame.srcdoc = html.replace("<head>", (head) => head + policy + '<meta name="openknot-scene-snapshots">');
};
