import { spawn } from "node:child_process";
import { parseConfig, type AddonConfig } from "./workspace.ts";
import { parseSnapshot, validFieldSelections, validSuppliedInputs } from "./model.ts";
import type { AnalysisContext, AnalysisFragment, LanguageAdapter } from "./analysis-types.ts";
import { validCapturedInput } from "./provenance-model.ts";
import { applyNodeContexts } from "./execution.ts";

/**
 * A bounded, versioned stdin/stdout protocol also supports non-JavaScript parsers.
 */
export async function runProcess(
  command: string[],
  input: unknown,
  cwd: string,
  timeout = 120_000,
  onStderr?: (message: string) => void,
  maxResponseBytes = 64 * 1024 * 1024,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const output: Buffer[] = [];
    let bytes = 0;
    let errorBytes = 0;
    let errorText = "";
    let failure: Error | undefined;
    let warned = false;

    /**
     * Reject once and terminate the child after an error or resource-limit violation.
     */
    const fail = (error: Error) => {
      if (failure) return;
      failure = error;
      clearTimeout(timer);
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
        reject(error);
      else child.kill();
    };
    const timer = setTimeout(
      () => fail(new Error(`Analyzer process timed out after ${timeout} ms`)),
      timeout,
    );
    child.stdout.on("data", (data: Buffer) => {
      if (failure) return;
      bytes += data.length;
      if (bytes > maxResponseBytes) {
        fail(
          new Error(
            `Analyzer response exceeds ${maxResponseBytes} bytes; increase addons[].maxResponseBytes`,
          ),
        );
        return;
      }
      output.push(data);
      if (!warned && bytes >= maxResponseBytes * 0.8) {
        warned = true;
        reportProgress(
          `Analyzer response is approaching its limit (${bytes}/${maxResponseBytes} bytes)`,
        );
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => {
      if (errorBytes < 4096) errorText += data.slice(0, 4096 - errorBytes);
      errorBytes += data.length;
      reportProgress(data);
    });
    /**
     * Keep callback failures inside the analyzer request's error handling.
     */
    function reportProgress(message: string) {
      try {
        onStderr?.(message);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    }
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.stdin.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") fail(error);
    });
    child.on("exit", () => {
      if (failure) reject(failure);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `Analyzer exited with ${code}${errorText ? `: ${errorText.trim()}` : ""}${
              /heap out of memory|heap limit/i.test(errorText)
                ? "\nFor a Node.js analyzer, add --max-old-space-size=<MiB> before the script in its command."
                : ""
            }`,
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(output).toString("utf8")));
      } catch {
        reject(new Error("Analyzer stdout must be a single JSON response"));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Validate an executable response using the same identities and spans as snapshots.
 */
export function parseFragment(response: unknown, context: AnalysisContext): AnalysisFragment {
  const envelope = response as {
    /**
     * Untrusted response version that must match the supported add-on protocol.
     */
    protocolVersion?: unknown;

    /**
     * Untrusted analyzer fragment validated before merging it into the graph.
     */
    analysis?: Partial<AnalysisFragment>;
  } | null;
  if (
    !envelope ||
    envelope.protocolVersion !== 1 ||
    !envelope.analysis ||
    typeof envelope.analysis !== "object"
  )
    throw new Error("Unsupported analyzer protocolVersion (expected 1)");
  const fragment = envelope.analysis;
  if (
    fragment.inputs !== undefined &&
    (!Array.isArray(fragment.inputs) || !fragment.inputs.every(validCapturedInput))
  )
    throw new Error("Invalid analyzer input fingerprints");
  if (
    ![
      fragment.nodes,
      fragment.edges,
      fragment.requests,
      fragment.diagnostics,
      fragment.unresolved,
      fragment.analyzedFiles,
    ].every(Array.isArray)
  )
    throw new Error("Incomplete analyzer fragment");
  const combinedNodes = [...(context.previous?.nodes ?? []), ...fragment.nodes!].map((node) => ({
    ...node,
    executionContexts: node.executionContexts ? [...node.executionContexts] : undefined,
  }));
  applyNodeContexts(combinedNodes, fragment.nodeContexts);
  parseSnapshot({
    schemaVersion: 1,
    project: "fragment",
    projects: context.projects,
    services: context.services,
    nodes: combinedNodes,
    edges: [
      ...fragment.edges!,
      ...fragment.requests!.map((request, index) => ({
        ...request,
        id: `validation-request:${index}`,
        to: request.from,
        kind: request.protocol,
        confidence: "inferred",
      })),
    ],
    diagnostics: fragment.diagnostics,
    unresolved: fragment.unresolved,
    callBoundaries: fragment.callBoundaries,
    coverage: { files: 0, analyzed: 0, languages: {} },
  });
  const nodeIds = new Set(combinedNodes.map((node) => node.id));
  const fileNames = new Set(context.files.map((file) => file.path));
  if (!fragment.analyzedFiles!.every((path) => typeof path === "string" && fileNames.has(path)))
    throw new Error("Analyzer claimed a file outside its inputs");
  if (
    !fragment.requests!.every(
      (request) =>
        request &&
        nodeIds.has(request.from) &&
        typeof request.protocol === "string" &&
        typeof request.method === "string" &&
        typeof request.address === "string" &&
        typeof request.evidence === "string" &&
        (request.runtimeDestinationEvidence === undefined ||
          typeof request.runtimeDestinationEvidence === "string") &&
        context.services.some((service) => service.id === request.serviceId) &&
        (request.targetServiceId === undefined ||
          context.services.some((service) => service.id === request.targetServiceId)) &&
        (request.supplied === undefined || validSuppliedInputs(request.supplied)) &&
        (request.selection === undefined || validFieldSelections(request.selection)) &&
        (request.logicalOperation === undefined || typeof request.logicalOperation === "string") &&
        (request.candidateTargetIds === undefined ||
          (Array.isArray(request.candidateTargetIds) &&
            request.candidateTargetIds.every(
              (id: unknown) => typeof id === "string" && nodeIds.has(id),
            ))) &&
        fileNames.has(request.file) &&
        Number.isSafeInteger(request.line) &&
        request.line > 0,
    )
  )
    throw new Error("Invalid analyzer boundary requests");
  return fragment as AnalysisFragment;
}

/**
 * Only explicitly trusted configuration is converted into executable adapters.
 */
export function executableAddon(config: AddonConfig): LanguageAdapter {
  return {
    id: config.id,
    extensions: config.extensions,
    /**
     * Ask a trusted analyzer for ecosystem-specific discovery hints when enabled.
     */
    async discover(root, exclude) {
      if (!config.discovery) return {};
      const response = await runProcess(
        config.command,
        { protocolVersion: 1, action: "discover", root, exclude },
        root,
        config.timeoutMs,
        undefined,
        config.maxResponseBytes,
      );
      if (
        typeof response !== "object" ||
        response === null ||
        !("discovery" in response) ||
        !("protocolVersion" in response) ||
        response.protocolVersion !== 1
      )
        throw new Error("Invalid discovery response");
      return parseConfig(response.discovery);
    },

    /**
     * Run the configured executable with the versioned protocol and validate its response.
     */
    async analyze(context) {
      const response = await runProcess(
        config.command,
        { protocolVersion: 1, ...context, progress: !!context.onProgress },
        context.root,
        config.timeoutMs,
        context.onProgress && ((message) => context.onProgress!(message.trimEnd())),
        config.maxResponseBytes,
      );
      return parseFragment(response, context);
    },
  };
}
