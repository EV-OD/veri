const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const HDL_GLOB = "**/*.{v,vh,sv,svh}";
const MODULE_RE = /\bmodule\s+([A-Za-z_][A-Za-z0-9_$]*)\b/g;
const INSTANCE_RE =
  /^\s*([A-Za-z_][A-Za-z0-9_$]*)\b\s*(?:#\s*\([\s\S]*?\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\b\s*\(/gm;
const RESERVED_INSTANCES = new Set([
  "module",
  "endmodule",
  "if",
  "for",
  "while",
  "case",
  "assign",
  "always",
  "initial",
  "begin",
  "end",
  "generate",
  "function",
  "task",
  "primitive",
]);

let moduleIndex = new Map();
let running = null;
let statusBar;
let dependencyProvider;
let output;
let refreshTimer;
let debugRefreshTimer;
let logBuffer = "";
const debugPanels = new Set();
const MAX_LOG_CHARS = 250000;
const lintDiagnostics = vscode.languages.createDiagnosticCollection("veri-flow");
let lintTimer = null;

function activate(context) {
  output = vscode.window.createOutputChannel("veri-Flow");
  dependencyProvider = new DependencyProvider();
  statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    92,
  );
  statusBar.command = "veriFlow.runSimulation";
  context.subscriptions.push(output, statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.runSimulation", runSimulation),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.stopSimulation", stopSimulation),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "veriFlow.viewDependencyGraph",
      viewDependencyGraph,
    ),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.viewSchematic", viewSchematic),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.refreshIndex", refreshIndex),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.showLog", showOutputLog),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.openDebugLog", openDebugLog),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("veriFlow.verifySetup", verifySetup),
  );
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      { language: "verilog" },
      new RunCodeLensProvider(),
    ),
  );
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider(
      "veriFlowDependencies",
      dependencyProvider,
    ),
  );
  context.subscriptions.push(registerSemanticTokens());

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!doc.fileName.match(/\.(v|sv)$/i)) return;
      if (lintTimer) clearTimeout(lintTimer);
      lintTimer = setTimeout(() => runLint(doc), 400);
    }),
  );
  context.subscriptions.push(lintDiagnostics);

  const watcher = vscode.workspace.createFileSystemWatcher(HDL_GLOB);
  watcher.onDidCreate(scheduleRefreshIndex);
  watcher.onDidChange(scheduleRefreshIndex);
  watcher.onDidDelete(scheduleRefreshIndex);
  context.subscriptions.push(watcher);

  vscode.window.onDidChangeActiveTextEditor(
    updateStatusBar,
    null,
    context.subscriptions,
  );
  refreshIndex();
  updateStatusBar();
}

function deactivate() {
  stopSimulation();
}

function logText(text) {
  logBuffer += text;
  if (logBuffer.length > MAX_LOG_CHARS) {
    logBuffer = logBuffer.slice(logBuffer.length - MAX_LOG_CHARS);
  }
  output.append(text);
  scheduleDebugPanelRefresh();
}

function logLine(text = "") {
  logText(`${text}\n`);
}

function clearLog() {
  logBuffer = "";
  output.clear();
  refreshDebugPanels();
}

async function refreshIndex() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
  moduleIndex = await buildModuleIndex();
  dependencyProvider.refresh();
  updateStatusBar();
}

function scheduleRefreshIndex() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(refreshIndex, 250);
}

async function buildModuleIndex() {
  const files = await vscode.workspace.findFiles(
    HDL_GLOB,
    "**/{node_modules,.git,build,out,dist,.next,coverage}/**",
  );
  const next = new Map();
  await Promise.all(
    files.map(async (uri) => {
      try {
        const text = await fs.promises.readFile(uri.fsPath, "utf8");
        const modules = parseModules(text);
        modules.forEach((moduleName) => {
          if (!next.has(moduleName)) {
            next.set(moduleName, { file: uri.fsPath, modules: [] });
          }
          next.get(moduleName).modules.push(moduleName);
        });
      } catch (error) {
        logLine(`Index skipped ${uri.fsPath}: ${error.message}`);
      }
    }),
  );
  return next;
}

function parseModules(text) {
  const modules = [];
  for (const match of text.matchAll(MODULE_RE)) {
    modules.push(match[1]);
  }
  return modules;
}

function parseInstantiations(text) {
  const names = new Set();
  const stripped = stripCommentsAndStrings(text);
  for (const match of stripped.matchAll(INSTANCE_RE)) {
    const moduleName = match[1];
    if (!RESERVED_INSTANCES.has(moduleName) && !moduleName.startsWith("$")) {
      names.add(moduleName);
    }
  }
  return [...names];
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/"([^"\\]|\\.)*"/g, '""');
}

async function resolveDependencyGraph(entryFile) {
  if (!moduleIndex.size) {
    await refreshIndex();
  }
  const nodes = new Map();
  const edges = [];
  const missing = new Set();
  const visiting = new Set();
  const visitedFiles = new Set();

  async function visitFile(file, parentModule) {
    const realFile = path.resolve(file);
    if (visitedFiles.has(realFile)) {
      return;
    }
    visitedFiles.add(realFile);

    let text = "";
    try {
      text = await fs.promises.readFile(realFile, "utf8");
    } catch (error) {
      missing.add(`${parentModule || "entry"} -> ${realFile}`);
      return;
    }

    const modules = parseModules(text);
    modules.forEach((name) => nodes.set(name, { name, file: realFile }));

    for (const moduleName of parseInstantiations(text)) {
      const owner = moduleIndex.get(moduleName);
      if (!owner) {
        missing.add(moduleName);
        if (parentModule) {
          edges.push({ from: parentModule, to: moduleName, missing: true });
        }
        continue;
      }

      const parents = parentModule ? [parentModule] : modules;
      parents.forEach((from) =>
        edges.push({ from, to: moduleName, missing: false }),
      );
      if (!visiting.has(moduleName)) {
        visiting.add(moduleName);
        await visitFile(owner.file, moduleName);
        visiting.delete(moduleName);
      }
    }
  }

  await visitFile(entryFile, null);
  const orderedFiles = [...visitedFiles];
  if (!orderedFiles.includes(path.resolve(entryFile))) {
    orderedFiles.push(path.resolve(entryFile));
  }
  return {
    nodes: [...nodes.values()],
    edges,
    missing: [...missing].sort(),
    files: orderedFiles,
  };
}

async function runSimulation(uri) {
  const editorFile =
    uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!editorFile) {
    vscode.window.showWarningMessage(
      "Open a Verilog testbench or source file first.",
    );
    return;
  }
  if (running) {
    const choice = await vscode.window.showWarningMessage(
      "A simulation is already running.",
      "Stop it",
    );
    if (choice === "Stop it") {
      stopSimulation();
    }
    return;
  }

  const config = await readConfig();
  const graph = await resolveDependencyGraph(editorFile);
  const workDir = workspaceRoot() || path.dirname(editorFile);
  const outDir = path.resolve(
    workDir,
    config.paths?.output_dir || "build",
  );
  await fs.promises.mkdir(outDir, { recursive: true });

  const basename = path.basename(editorFile).replace(/\.(sv|v)$/i, "");
  const binary = path.join(outDir, `${basename}.vvp`);
  const includeArgs = (config.paths?.include_dirs || []).flatMap((dir) => [
    "-I",
    path.resolve(workDir, dir),
  ]);
  const standard = config.standards?.verilog || "v2005";
  const compiler =
    vscode.workspace.getConfiguration("veriFlow").get("compiler") ||
    config.compiler ||
    "iverilog";
  const files = orderFilesForIverilog(graph.files, editorFile);
  const args = [
    `-g${normalizeCompilerStandard(standard, compiler)}`,
    ...includeArgs,
    "-o",
    binary,
    ...files,
  ];

  clearLog();
  output.show(true);
  logLine(`veri-Flow simulation`);
  logLine(`Compiler: ${compiler}`);
  logLine(`Entry: ${editorFile}`);
  logLine(`Files:\n${files.map((f) => `  ${f}`).join("\n")}`);
  if (graph.missing.length) {
    logLine(`Missing modules: ${graph.missing.join(", ")}`);
  }

  setRunning({ label: "Compiling", processes: [] });
  try {
    await runProcess(compiler, args, outDir);
    const vcdBefore = await newestVcd(outDir);
    setRunning({ label: "Simulating", processes: [] });
    await runProcess("vvp", [binary], workDir);
    const vcdAfter = await newestVcd(outDir);
    vscode.window.showInformationMessage("veri-Flow simulation finished.");
    if (vscode.workspace.getConfiguration("veriFlow").get("autoOpenWaveform")) {
      const vcd = newerVcd(vcdBefore, vcdAfter);
      if (vcd) {
        await vscode.commands.executeCommand(
          "vscode.open",
          vscode.Uri.file(vcd),
        );
      }
    }
  } catch (error) {
    if (error.message !== "stopped") {
      vscode.window.showErrorMessage(`Simulation failed: ${error.message}`);
      logLine(`\nFailed: ${error.message}`);
    }
  } finally {
    setRunning(null);
  }
}

function orderFilesForIverilog(files, entryFile) {
  const entry = path.resolve(entryFile);
  return [...new Set(files.map((file) => path.resolve(file)))].sort((a, b) => {
    if (a === entry) return 1;
    if (b === entry) return -1;
    return a.localeCompare(b);
  });
}

function normalizeCompilerStandard(standard, compiler) {
  const value = String(standard || "2005").trim();
  if (!/iverilog$/i.test(String(compiler || ""))) {
    return value;
  }
  const match = value.match(/^v(\d{4}(?:-sv)?)$/i);
  return match ? match[1] : value;
}

function runProcess(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false });
    running?.processes.push(child);
    logLine(`\n$ ${command} ${args.map(shellQuote).join(" ")}`);
    child.stdout.on("data", (data) => logText(data.toString()));
    child.stderr.on("data", (data) => logText(data.toString()));
    child.on("error", (error) => reject(error));
    child.on("close", (code, signal) => {
      if (!running) {
        reject(new Error("stopped"));
      } else if (signal) {
        reject(new Error(`terminated by ${signal}`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

function stopSimulation() {
  if (!running) {
    vscode.window.showInformationMessage("No veri-Flow simulation is running.");
    return;
  }
  const processes = running.processes || [];
  running = null;
  processes.forEach((child) => {
    try {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) child.kill("SIGKILL");
      }, 1000);
    } catch {
      // Process may already be gone.
    }
  });
  logLine("\nSimulation stopped.");
  vscode.window.showInformationMessage("veri-Flow simulation stopped.");
  updateStatusBar();
}

async function viewDependencyGraph(uri) {
  const entryFile =
    uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!entryFile) {
    vscode.window.showWarningMessage("Open a Verilog file first.");
    return;
  }
  debugLog(`[DependencyGraph] Entry: ${entryFile}`);
  const graph = await resolveDependencyGraph(entryFile);
  debugLog(
    `[DependencyGraph] Nodes: ${graph.nodes.length}, Edges: ${graph.edges.length}, Files: ${graph.files.length}`,
  );
  debugLog(
    `[DependencyGraph] Modules: ${graph.nodes.map((n) => n.name).join(", ")}`,
  );
  if (graph.missing.length) {
    debugLog(`[DependencyGraph] Missing modules: ${graph.missing.join(", ")}`);
  }
  debugLog(
    `[DependencyGraph] Resolved files:\n${graph.files.map((f) => `  ${f}`).join("\n")}`,
  );
  const panel = vscode.window.createWebviewPanel(
    "veriFlowDependencyGraph",
    `Dependencies: ${path.basename(entryFile)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true },
  );
  panel.webview.html = renderDependencyGraph(graph, entryFile);
}

async function viewSchematic(uri) {
  const entryFile =
    uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!entryFile) {
    vscode.window.showWarningMessage("Open a Verilog file first.");
    return;
  }
  debugLog(`[Schematic] View requested for: ${entryFile}`);
  const graph = await resolveDependencyGraph(entryFile);
  debugLog(
    `[Schematic] Dependency graph resolved: ${graph.nodes.length} nodes, ${graph.files.length} files`,
  );

  let svgContent = "";
  let svgPath = "";
  let netlistPath = "";
  let errorMsg = "";
  const useNetlistSvg = vscode.workspace
    .getConfiguration("veriFlow")
    .get("enableYosysSchematic");

  if (useNetlistSvg) {
    try {
      const result = await yosysNetlistSvg(entryFile, graph.files);
      svgContent = result.svg;
      svgPath = result.svgPath;
      netlistPath = result.netlistPath;
      debugLog(`[Schematic] netlistsvg generated: ${svgPath}`);
    } catch (err) {
      errorMsg = err.message;
      logLine(`netlistsvg failed: ${errorMsg}`);
      debugLog(`[Schematic] netlistsvg error: ${errorMsg}`);
    }
  } else {
    debugLog(`[Schematic] netlistsvg disabled in settings`);
  }

  const panel = vscode.window.createWebviewPanel(
    "veriFlowSchematic",
    `Schematic: ${path.basename(entryFile)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true },
  );
  panel.webview.html = renderSchematicSvg(entryFile, svgContent, {
    svgPath,
    netlistPath,
    error: errorMsg,
  });
}

function showOutputLog() {
  output.show(true);
}

function openDebugLog() {
  const panel = vscode.window.createWebviewPanel(
    "veriFlowDebugLog",
    "veri-Flow Debug Log",
    vscode.ViewColumn.Beside,
    { enableScripts: true },
  );
  debugPanels.add(panel);
  panel.onDidDispose(() => debugPanels.delete(panel));
  panel.webview.html = renderDebugLog();
}

function refreshDebugPanels() {
  if (debugRefreshTimer) {
    clearTimeout(debugRefreshTimer);
    debugRefreshTimer = undefined;
  }
  debugPanels.forEach((panel) => {
    panel.webview.html = renderDebugLog();
  });
}

function scheduleDebugPanelRefresh() {
  if (!debugPanels.size) {
    return;
  }
  if (debugRefreshTimer) {
    return;
  }
  debugRefreshTimer = setTimeout(refreshDebugPanels, 250);
}

async function verifySetup() {
  const tools = [
    { id: "iverilog", label: "iverilog (compiler)", args: ["-V"] },
    { id: "vvp", label: "vvp (simulator)", args: [] },
    { id: "yosys", label: "yosys (synthesis)", args: ["--version"] },
    { id: "netlistsvg", label: "netlistsvg (schematic)", args: [] },
  ];
  const results = [];
  for (const tool of tools) {
    results.push(await checkTool(tool.id, tool.label, tool.args));
  }
  results.push({
    id: "wavetrace",
    label: "wavetrace (waveform viewer)",
    installed: !!vscode.extensions.getExtension("wavetrace.wavetrace"),
    version: "",
    path: vscode.extensions.getExtension("wavetrace.wavetrace")
      ? "VS Code extension"
      : "",
  });
  const panel = vscode.window.createWebviewPanel(
    "veriFlowSetupCheck",
    "veri-Flow Setup Verification",
    vscode.ViewColumn.Beside,
    { enableScripts: true },
  );
  panel.webview.html = renderSetupResults(results);
}

async function runLint(doc) {
  const filePath = doc.fileName;
  const workDir = workspaceRoot() || path.dirname(filePath);
  const compiler = vscode.workspace.getConfiguration("veriFlow").get("compiler") || "iverilog";
  const config = await readConfig();
  const graph = await resolveDependencyGraph(filePath);
  const allFiles = graph.files.filter((f) => f !== filePath);
  const includeArgs = (config.paths?.include_dirs || []).flatMap((dir) => [
    "-I",
    path.resolve(workDir, dir),
  ]);
  const args = ["-Wall", "-o", "/dev/null", ...includeArgs, ...allFiles, filePath];
  let stderr = "";
  const child = spawn(compiler, args, { cwd: workDir, shell: false });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("error", () => lintDiagnostics.delete(doc.uri));
  child.on("close", (code) => {
    const diagnostics = [];
    if (stderr) {
      const lines = stderr.split("\n");
      for (const line of lines) {
        const m = line.match(/^([^:]+):(\d+):\s*(error|warning|syntax error):\s*(.+)$/i);
        if (!m) continue;
        let errFile = m[1];
        if (!path.isAbsolute(errFile)) errFile = path.resolve(workDir, errFile);
        if (errFile !== filePath) continue;
        const lineNum = parseInt(m[2], 10) - 1;
        if (lineNum < 0) continue;
        const severity = m[3].toLowerCase() === "warning"
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error;
        const range = new vscode.Range(lineNum, 0, lineNum, 65535);
        diagnostics.push(new vscode.Diagnostic(range, m[4], severity));
      }
    }
    lintDiagnostics.set(doc.uri, diagnostics);
  });
}

function checkTool(cmd, label, versionArgs) {
  return new Promise((resolve) => {
    let version = "";
    let pathFound = "";
    const child = spawn("which", [cmd], { shell: false })
      .on("error", () => {
        resolve({ label, installed: false, version: "", path: "" });
      });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("close", (code) => {
      if (code !== 0 || !stdout.trim()) {
        resolve({ label, installed: false, version: "", path: "" });
        return;
      }
      pathFound = stdout.trim().split("\n")[0];
      if (!versionArgs || versionArgs.length === 0) {
        resolve({ label, installed: true, version: "detected", path: pathFound });
        return;
      }
      let vOut = "";
      const vChild = spawn(cmd, versionArgs, { shell: false });
      vChild.stdout.on("data", (d) => { vOut += d; });
      vChild.stderr.on("data", (d) => { vOut += d; });
      vChild.on("close", () => {
        const v = vOut.trim().split("\n")[0].trim().replace(/^[vV]/, "");
        resolve({ label, installed: true, version: v || "detected", path: pathFound });
      });
      setTimeout(() => { if (!vChild.killed) { vChild.kill(); resolve({ label, installed: true, version: "detected", path: pathFound }); } }, 2000);
    });
  });
}

function renderSetupResults(results) {
  const rows = results
    .map(
      (r) => `
    <tr>
      <td>${escapeHtml(r.label)}</td>
      <td class="${r.installed ? "ok" : "err"}">${r.installed ? "✓ Installed" : "✗ Not found"}</td>
      <td>${r.installed ? escapeHtml(r.path) : "—"}</td>
      <td><span class="chip ${r.installed ? "chip-ok" : "chip-err"}">${r.installed ? "OK" : "MISSING"}</span></td>
    </tr>`,
    )
    .join("");
  const allOk = results.every((r) => r.installed);
  return htmlShell(
    "Setup Verification",
    `
    <section class="topbar">
      <div>
        <h1>Setup Verification</h1>
        <p>${allOk ? "All required tools are installed" : "Some tools are missing — install them to enable all features"}</p>
      </div>
      <div class="actions">
        <span class="chip ${allOk ? "chip-ok" : "chip-err"}">${allOk ? "ALL OK" : "ISSUES FOUND"}</span>
      </div>
    </section>
    <main class="split">
      <div style="padding: 20px;">
        <table class="setup-table">
          <thead><tr><th>Tool</th><th>Status</th><th>Path</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div style="margin-top: 24px; padding: 16px; background: var(--panel); border-radius: 8px;">
          <h2>Installation Notes</h2>
          <ul style="margin: 8px 0 0; padding-left: 18px; line-height: 1.8;">
            <li><strong>iverilog / vvp</strong>: <code>sudo apt install iverilog</code> (Linux) or <a href="https://bleyer.org/icarus/">Icarus Verilog</a> (Windows/macOS)</li>
            <li><strong>yosys</strong>: <code>sudo apt install yosys</code> (Linux) or <a href="https://github.com/YosysHQ/yosys">Yosys GitHub</a></li>
            <li><strong>netlistsvg</strong>: <code>npm install -g netlistsvg</code></li>
            <li><strong>wavetrace</strong>: Install <strong>WaveTrace</strong> from the VS Code marketplace — <code>ext: wavetrace.wavetrace</code> — for in-editor VCD waveform viewing.</li>
          </ul>
        </div>
      </div>
      <aside>
        <h2>Feature Overview</h2>
        <table class="ftable">
          ${results.map((r) => {
            const feature = ({ iverilog: "Simulation", vvp: "Simulation", yosys: "Schematic", netlistsvg: "SVG Render", wavetrace: "Waveform Viewer" })[r.id] || "—";
            return `<tr><td class="${r.installed ? "ok" : "err"}">${r.installed ? "✓" : "✗"}</td><td>${escapeHtml(r.label.replace(/\(.*\)/, "").trim())}</td><td>${feature}</td></tr>`;
          }).join("")}
        </table>
      </aside>
    </main>
    <style>
      .setup-table { width: 100%; border-collapse: collapse; font-size: 13px; }
      .setup-table th { text-align: left; padding: 8px 12px; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid var(--line); }
      .setup-table td { padding: 10px 12px; border-bottom: 1px solid var(--line); }
      .setup-table .ok { color: var(--good); font-weight: 600; }
      .setup-table .err { color: var(--danger); font-weight: 600; }
      .chip { display: inline-block; padding: 2px 10px; border-radius: 10px; font-size: 11px; font-weight: 600; }
      .chip-ok { background: rgba(139,209,124,.15); color: var(--good); border: 1px solid var(--good); }
      .chip-err { background: rgba(255,122,138,.15); color: var(--danger); border: 1px solid var(--danger); }
      ul a { color: var(--accent); }
      .ftable { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }
      .ftable td { padding: 6px 8px; border-bottom: 1px solid var(--line); }
      .ftable td:first-child { width: 24px; text-align: center; }
      .ftable .ok { color: var(--good); }
      .ftable .err { color: var(--danger); }
    </style>
  `,
  );
}

function yosysNetlistSvg(entryFile, files) {
  return new Promise((resolve, reject) => {
    const workDir = workspaceRoot() || path.dirname(entryFile);
    const config = readConfigSync();
    const outDir = path.resolve(workDir, config.paths?.output_dir || "build");
    const baseName = path.basename(entryFile).replace(/\.(sv|v)$/i, "");
    const netlistPath = path.join(outDir, `${baseName}.yosys.json`);
    const svgPath = path.join(outDir, `${baseName}.svg`);
    const tmpJson = path.join(os.tmpdir(), `veri-flow-${Date.now()}.json`);
    const skinPath = path.join(__dirname, "media", "eda-dark.svg");

    const yosysScript = [
      `read_verilog ${files.map((file) => yosysQuote(file)).join(" ")}`,
      `hierarchy -auto-top`,
      `proc`,
      `opt`,
      `write_json ${yosysQuote(tmpJson)}`,
    ];
    const yosysCmd = `yosys -q -p ${yosysQuote(yosysScript.join("; "))}`;
    debugLog(`[Schematic] Yosys: ${yosysCmd}`);

    spawn("yosys", ["-q", "-p", yosysScript.join("; ")], {
      cwd: workDir,
      shell: false,
    })
      .on("error", (err) => {
        reject(new Error(`yosys not found: ${err.message}`));
      })
      .on("close", async (code) => {
        if (code !== 0) {
          reject(new Error(`yosys exited with code ${code}`));
          return;
        }
        try {
          await fs.promises.mkdir(outDir, { recursive: true });
          await fs.promises.copyFile(tmpJson, netlistPath);
          debugLog(`[Schematic] JSON saved: ${netlistPath}`);

          const netlistSvgCmd = `netlistsvg ${yosysQuote(tmpJson)} --skin ${yosysQuote(skinPath)} -o ${yosysQuote(svgPath)}`;
          debugLog(`[Schematic] netlistsvg: ${netlistSvgCmd}`);

          spawn("netlistsvg", [tmpJson, "--skin", skinPath, "-o", svgPath], {
            cwd: workDir,
            shell: false,
          })
            .on("error", (err) => {
              reject(new Error(`netlistsvg not found: ${err.message}`));
            })
            .on("close", async (code2) => {
              fs.promises.unlink(tmpJson).catch(() => {});
              if (code2 !== 0) {
                reject(new Error(`netlistsvg exited with code ${code2}`));
                return;
              }
              try {
                let svg = await fs.promises.readFile(svgPath, "utf8");
                svg = restyleSchematicSvg(svg);
                await fs.promises.writeFile(svgPath, svg, "utf8");
                debugLog(
                  `[Schematic] SVG generated: ${svgPath} (${svg.length} bytes)`,
                );
                resolve({ svg, svgPath, netlistPath });
              } catch (e) {
                reject(new Error(`cannot read SVG: ${e.message}`));
              }
            });
        } catch (err) {
          reject(err);
        }
      });
  });
}

function restyleSchematicSvg(svg) {
  const PAD = 20;
  const m = svg.match(/<svg([^>]*)>/);
  if (!m) return svg;
  let attrs = m[1];
  const wm = attrs.match(/\swidth="([\d.]+)"/);
  const hm = attrs.match(/\sheight="([\d.]+)"/);
  const w = wm ? parseFloat(wm[1]) : 0;
  const h = hm ? parseFloat(hm[1]) : 0;
  let cleaned = svg.replace(
    /<circle([^>]*?)\sstyle="fill:#000"([^>]*?)\/?>/g,
    "<circle$1$2/>",
  );
  cleaned = cleaned.replace(
    /<text([^>]*?)\sstyle="fill:#000;?\s*stroke:none"([^>]*?)>/g,
    "<text$1$2>",
  );
  cleaned = cleaned.replace(
    /(<g\s[^>]*?\bs:type="inputExt"[^>]*?)/g,
    '$1 class="__veri_in__"',
  );
  cleaned = cleaned.replace(
    /(<g\s[^>]*?\bs:type="outputExt"[^>]*?)/g,
    '$1 class="__veri_out__"',
  );
  const result = cleaned.replace(/<svg([^>]*)>/, (_match, _attrs) => {
    if (!/xmlns:s=/.test(attrs)) {
      attrs += ' xmlns:s="https://github.com/nturley/netlistsvg"';
    }
    if (!/\soverflow=/.test(attrs)) {
      attrs += ' overflow="visible"';
    }
    if (w > 0 && h > 0) {
      attrs = attrs.replace(/\swidth="[\d.]+"/, ` width="${w + PAD * 2}"`);
      attrs = attrs.replace(/\sheight="[\d.]+"/, ` height="${h + PAD * 2}"`);
      if (!/viewBox=/.test(attrs)) {
        attrs += ` viewBox="${-PAD} ${-PAD} ${w + PAD * 2} ${h + PAD * 2}"`;
      }
    }
    return `<svg${attrs}>`;
  });
  return result;
}

function debugLog(message) {
  logLine(`[DEBUG] ${message}`);
}

function renderDependencyGraph(graph, entryFile) {
  const payload = JSON.stringify(graph);
  return htmlShell(
    "Dependency Graph",
    `
    <section class="topbar">
      <div>
        <h1>${escapeHtml(path.basename(entryFile))}</h1>
        <p>${graph.nodes.length} modules &middot; ${graph.edges.length} links &middot; ${graph.files.length} files</p>
      </div>
      <div class="actions">
        <button id="fit" title="Fit graph">Fit</button>
        <button id="toggle" title="Toggle missing modules">Missing</button>
      </div>
    </section>
    <main class="split">
      <div class="canvas" id="canvas"><div class="init-status">Loading graph...</div></div>
      <aside>
        <h2>Resolved Files</h2>
        <ol>${graph.files.map((file) => `<li>${escapeHtml(relativePath(file))}</li>`).join("")}</ol>
        <h2>Missing</h2>
        <div class="chips">${graph.missing.length ? graph.missing.map((name) => `<span>${escapeHtml(name)}</span>`).join("") : "<em>None</em>"}</div>
      </aside>
    </main>
    <script id="payload" type="application/json">${payload}</script>
    <script>${webviewGraphScript()}</script>
  `,
  );
}

function renderSchematicSvg(entryFile, svgContent, opts) {
  const hasSvg = svgContent && svgContent.length > 0;
  const svgPath = opts.svgPath || "";
  const netlistPath = opts.netlistPath || "";
  const error = opts.error || "";

  const pathInfo = [];
  if (svgPath)
    pathInfo.push(
      `<span class="netlist-path" title="${escapeHtml(svgPath)}">svg saved</span>`,
    );
  if (netlistPath)
    pathInfo.push(
      `<span class="netlist-path" title="${escapeHtml(netlistPath)}">netlist saved</span>`,
    );

  let body = "";
  if (error && !hasSvg) {
    body = `<div class="error-state">netlistsvg failed: ${escapeHtml(error)}<br>Make sure netlistsvg is installed: <code>npm install -g netlistsvg</code></div>`;
  } else if (hasSvg) {
    body = `<div class="canvas schematic" id="canvas">${svgContent}</div>`;
  } else {
    body = `<div class="canvas schematic" id="canvas"><div class="init-status">Loading schematic...</div></div>`;
  }

  return htmlShell(
    "Schematic Viewer",
    `
    <section class="topbar">
      <div>
        <h1>${escapeHtml(path.basename(entryFile))}</h1>
        <p>netlistsvg schematic ${pathInfo.length ? pathInfo.join(" ") : ""}</p>
      </div>
      <div class="actions">
        <button id="zoomIn" title="Zoom in">+</button>
        <button id="zoomOut" title="Zoom out">-</button>
        <button id="fit" title="Fit">Fit</button>
      </div>
    </section>
    <main class="schematic-wrap">${body}</main>
    <script>${webviewSvgScript()}</script>
  `,
  );
}

function htmlShell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #111318;
    --panel: #171b22;
    --panel-2: #202733;
    --text: #eef2f8;
    --muted: #9aa7b8;
    --line: #354052;
    --accent: #5ad0ff;
    --good: #8bd17c;
    --warn: #ffcc66;
    --danger: #ff7a8a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    color: var(--text);
    background: var(--bg);
    font: 13px/1.45 var(--vscode-font-family, system-ui, sans-serif);
    overflow: hidden;
  }
  .topbar {
    min-height: 72px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 18px;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }
  h1, h2, p { margin: 0; }
  h1 { font-size: 18px; font-weight: 650; letter-spacing: 0; }
  h2 { margin: 16px 0 8px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .08em; }
  p { color: var(--muted); margin-top: 4px; }
  .actions { display: flex; gap: 8px; }
  button {
    height: 30px;
    min-width: 34px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 6px;
    color: var(--text);
    background: var(--panel-2);
    cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  .split {
    height: calc(100vh - 72px);
    display: grid;
    grid-template-columns: minmax(0, 1fr) 300px;
  }
  .schematic-wrap { height: calc(100vh - 72px); }
  .log-wrap {
    height: calc(100vh - 72px);
    overflow: auto;
    background: #0d1117;
  }
  pre {
    margin: 0;
    padding: 18px;
    color: #d7dee9;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font: 12px/1.55 var(--vscode-editor-font-family, ui-monospace, monospace);
  }
  .canvas {
    position: relative;
    height: 100%;
    overflow: hidden;
    background-size: 24px 24px;
  }
  aside {
    min-width: 0;
    overflow: auto;
    padding: 0 16px 16px;
    border-left: 1px solid var(--line);
    background: var(--panel);
  }
  ol { margin: 0; padding-left: 18px; color: var(--muted); }
  li { margin: 6px 0; overflow-wrap: anywhere; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chips span, em {
    color: var(--muted);
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 4px 8px;
    font-style: normal;
  }
  svg { width: 100%; height: 100%; display: block; }
  .node rect {
    fill: #1c2430;
    stroke: #5d6c82;
    stroke-width: 1.25;
    rx: 8;
  }
  .node.top rect { stroke: var(--accent); stroke-width: 2; }
  .node.missing rect { stroke: var(--danger); stroke-dasharray: 4 4; }
  .node text { fill: var(--text); font-size: 12px; pointer-events: none; }
  .edge { stroke: #5d6c82; stroke-width: 1.4; fill: none; marker-end: url(#arrow); }
  .edge.missing { stroke: var(--danger); stroke-dasharray: 5 4; }
  .edge-label { fill: var(--muted); font-size: 10px; }
  .schematic-wrap { overflow: auto; display: flex; align-items: flex-start; justify-content: center; background: #0f172a; background-image: linear-gradient(rgba(30,41,59,.5) 1px, transparent 1px), linear-gradient(90deg, rgba(30,41,59,.5) 1px, transparent 1px); background-size: 24px 24px; background-attachment: fixed; }
  .schematic-wrap .canvas { overflow: visible; }
  .schematic-wrap .canvas svg { display: block; overflow: visible; }
  .init-status { padding: 40px 20px; color: var(--muted); text-align: center; font-size: 14px; }
  .error-state { padding: 40px 20px; color: var(--danger); text-align: center; font-size: 13px; line-height:1.7; }
  .error-state code { background: var(--panel-2); padding: 2px 8px; border-radius: 4px; }
  .netlist-path { color: var(--good); font-size: 11px; margin-left: 8px; cursor: help; }
  @media (max-width: 760px) {
    .split { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) 220px; }
    aside { border-left: 0; border-top: 1px solid var(--line); }
    .topbar { align-items: flex-start; }
  }
</style>
</head>
<body>${body}</body>
</html>`;
}

function renderDebugLog() {
  const status = running ? `Running: ${running.label}` : "Idle";
  const content =
    logBuffer ||
    "No log output yet. Run a simulation to capture compiler and simulator details.";
  return htmlShell(
    "Debug Log",
    `
    <section class="topbar">
      <div>
        <h1>Debug Log</h1>
        <p>${escapeHtml(status)} &middot; ${logBuffer.length} characters captured</p>
      </div>
      <div class="actions">
        <button id="copy" title="Copy log">Copy</button>
      </div>
    </section>
    <main class="log-wrap">
      <pre id="log">${escapeHtml(content)}</pre>
    </main>
    <script>
      const log = document.getElementById('log');
      document.getElementById('copy').addEventListener('click', async () => {
        await navigator.clipboard.writeText(log.textContent);
      });
    </script>
  `,
  );
}

function webviewSvgScript() {
  var c = [
    'var _svgCanvas = document.getElementById("canvas");',
    "if (_svgCanvas) {",
    '  var svgEl = _svgCanvas.querySelector("svg");',
    '  if (svgEl) { svgEl.style.maxWidth = "100%"; svgEl.style.maxHeight = "100%"; svgEl.style.display = "block"; svgEl.style.margin = "auto"; }',
    "}",
    "var _scale = 1, _offset = {x:0,y:0}, _drag = null;",
    "function _update() {",
    '  if (_svgCanvas) _svgCanvas.style.transform = "scale("+_scale+") translate("+_offset.x+"px,"+_offset.y+"px)";',
    '  _svgCanvas.style.transformOrigin = "0 0";',
    "}",
    'document.getElementById("zoomIn")?.addEventListener("click",function(){_scale=Math.min(3,_scale+.15);_update();});',
    'document.getElementById("zoomOut")?.addEventListener("click",function(){_scale=Math.max(.3,_scale-.15);_update();});',
    'document.getElementById("fit")?.addEventListener("click",function(){_scale=1;_offset={x:0,y:0};_update();});',
    "if (_svgCanvas) {",
    '  _svgCanvas.addEventListener("pointerdown",function(e){_drag={x:e.clientX,y:e.clientY,ox:_offset.x,oy:_offset.y};_svgCanvas.setPointerCapture(e.pointerId);});',
    '  _svgCanvas.addEventListener("pointermove",function(e){if(!_drag)return;_offset.x=_drag.ox+e.clientX-_drag.x;_offset.y=_drag.oy+e.clientY-_drag.y;_update();});',
    '  _svgCanvas.addEventListener("pointerup",function(){_drag=null;});',
    '  _svgCanvas.addEventListener("wheel",function(e){e.preventDefault();_scale=Math.max(.3,Math.min(3,_scale+(e.deltaY<0?.08:-.08)));_update();},{passive:false});',
    "}",
  ];
  return c.join("\n");
}

function webviewGraphScript(isSchematic = false) {
  return `
try {
var _veriLoaded = true;
document.getElementById('canvas').innerHTML = '<div class="init-status">Script loaded, rendering...</div>';
} catch(e){}
var _veriData = JSON.parse(document.getElementById('payload').textContent);
var _veriCanvas = document.getElementById('canvas');
var scale = 1;
var offset = { x: 0, y: 0 };
var showMissing = true;
var drag = null;
var stage = null;

function layout(data) {
  const rawNames = data.modules || data.nodes.map(function(n) { return n.name; });
  var names = [];
  var seen = {};
  rawNames.forEach(function(n) {
    var key = typeof n === 'string' ? n : n.name;
    if (!seen[key]) { seen[key] = true; names.push(key); }
  });
  var edges = data.edges || [];
  var top = data.top || (data.nodes && data.nodes[0] && data.nodes[0].name) || names[0] || 'top';
  var levels = {};
  levels[top] = 0;
  for (var i = 0; i < names.length + 4; i++) {
    edges.forEach(function(edge) {
      if (levels[edge.from] != null && levels[edge.to] == null) levels[edge.to] = levels[edge.from] + 1;
    });
  }
  names.forEach(function(name) { if (levels[name] == null) levels[name] = 0; });
  var buckets = {};
  names.forEach(function(name) {
    var level = levels[name];
    if (!buckets[level]) buckets[level] = [];
    buckets[level].push(name);
  });
  var nodes = names.map(function(name, idx) {
    var level = levels[name];
    var bucket = buckets[level];
    var index = bucket.indexOf(name);
    var maxLen = ${isSchematic ? 22 : 30};
    var label = name.length > maxLen ? name.slice(0, ${isSchematic ? 19 : 27}) + '...' : name;
    return {
      name: name,
      label: label,
      x: 90 + level * 260,
      y: 70 + index * 104 + (level % 2) * 28,
      w: ${isSchematic ? 184 : 196},
      h: ${isSchematic ? 62 : 56},
      top: name === top,
      missing: edges.some(function(e) { return e.to === name && e.missing; })
    };
  });
  return { nodes: nodes, edges: edges };
}

function createSvgElement(tag, attrs, parent) {
  var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    var keys = Object.keys(attrs);
    for (var k = 0; k < keys.length; k++) {
      var v = attrs[keys[k]];
      if (v != null) el.setAttribute(keys[k], String(v));
    }
  }
  if (parent) parent.appendChild(el);
  return el;
}

function draw() {
  try {
    var graph = layout(_veriData);
    var visibleEdges = graph.edges.filter(function(e) { return showMissing || !e.missing; });
    var S = 'http://www.w3.org/2000/svg';
    _veriCanvas.innerHTML = '';
    var svg = document.createElementNS(S, 'svg');
    svg.setAttribute('viewBox', '0 0 1400 900');
    svg.setAttribute('aria-label', 'Graph');
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.display = 'block';
    var defs = document.createElementNS(S, 'defs');
    var marker = document.createElementNS(S, 'marker');
    marker.setAttribute('id', 'arrow');
    marker.setAttribute('markerWidth', '10');
    marker.setAttribute('markerHeight', '10');
    marker.setAttribute('refX', '8');
    marker.setAttribute('refY', '3');
    marker.setAttribute('orient', 'auto');
    var arrowPath = document.createElementNS(S, 'path');
    arrowPath.setAttribute('d', 'M0,0 L0,6 L9,3 z');
    arrowPath.setAttribute('fill', '#5d6c82');
    marker.appendChild(arrowPath);
    defs.appendChild(marker);
    svg.appendChild(defs);
    var stageEl = document.createElementNS(S, 'g');
    stageEl.setAttribute('id', 'stage');
    svg.appendChild(stageEl);
    _veriCanvas.appendChild(svg);
    stage = stageEl;
    updateTransform();
    var byName = {};
    graph.nodes.forEach(function(n) { byName[n.name] = n; });
    visibleEdges.forEach(function(edge) {
      var from = byName[edge.from];
      var to = byName[edge.to];
      if (!from || !to) return;
      var x1 = from.x + from.w;
      var y1 = from.y + from.h / 2;
      var x2 = to.x;
      var y2 = to.y + to.h / 2;
      var mid = Math.max(x1 + 36, (x1 + x2) / 2);
      createSvgElement('path', {
        'class': 'edge' + (edge.missing ? ' missing' : ''),
        'd': 'M' + x1 + ',' + y1 + ' C' + mid + ',' + y1 + ' ' + mid + ',' + y2 + ' ' + x2 + ',' + y2
      }, stage);
      if (edge.label) {
        createSvgElement('text', {
          'class': 'edge-label',
          'x': (x1 + x2) / 2,
          'y': (y1 + y2) / 2 - 6
        }, stage).textContent = edge.label;
      }
    });
    graph.nodes.forEach(function(node) {
      var g = createSvgElement('g', {
        'class': 'node' + (node.top ? ' top' : '') + (node.missing ? ' missing' : ''),
        'transform': 'translate(' + node.x + ' ' + node.y + ')'
      }, stage);
      createSvgElement('rect', { 'width': node.w, 'height': node.h, 'rx': 8 }, g);
      var t1 = createSvgElement('text', { 'x': 14, 'y': 26 }, g);
      t1.textContent = node.label;
      var sub = node.top ? 'top module' : '${isSchematic ? "cell" : "module"}';
      var t2 = createSvgElement('text', { 'x': 14, 'y': 44, 'fill': '#9aa7b8' }, g);
      t2.textContent = sub;
    });
  } catch (err) {
    _veriCanvas.innerHTML = '<div style="padding:20px;color:#ff7a8a;font-family:monospace">Render error: ' + escapeSvg(String(err.message || err)) + '</div>';
  }
}
function updateTransform() {
  if (stage) {
    stage.setAttribute('transform', 'translate(' + offset.x + ' ' + offset.y + ') scale(' + scale + ')');
  }
}
function escapeSvg(value) {
  return String(value).replace(/[&<>"]/g, function(ch) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]); });
}
function fit() {
  scale = 1;
  offset = { x: 0, y: 0 };
  updateTransform();
}
function toggleMissing() { showMissing = !showMissing; draw(); }
function zoomIn() { scale = Math.min(2.4, scale + .15); updateTransform(); }
function zoomOut() { scale = Math.max(.35, scale - .15); updateTransform(); }
function onPointerDown(e) { drag = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y }; _veriCanvas.setPointerCapture(e.pointerId); }
function onPointerMove(e) {
  if (!drag) return;
  offset.x = drag.ox + e.clientX - drag.x;
  offset.y = drag.oy + e.clientY - drag.y;
  updateTransform();
}
function onPointerUp() { drag = null; }
function onWheel(e) {
  e.preventDefault();
  scale = Math.max(.35, Math.min(2.4, scale + (e.deltaY < 0 ? .08 : -.08)));
  updateTransform();
}
var fitBtn = document.getElementById('fit');
if (fitBtn) fitBtn.addEventListener('click', fit);
var toggleBtn = document.getElementById('toggle');
if (toggleBtn) toggleBtn.addEventListener('click', toggleMissing);
var zoomInBtn = document.getElementById('zoomIn');
if (zoomInBtn) zoomInBtn.addEventListener('click', zoomIn);
var zoomOutBtn = document.getElementById('zoomOut');
if (zoomOutBtn) zoomOutBtn.addEventListener('click', zoomOut);
_veriCanvas.addEventListener('pointerdown', onPointerDown);
_veriCanvas.addEventListener('pointermove', onPointerMove);
_veriCanvas.addEventListener('pointerup', onPointerUp);
_veriCanvas.addEventListener('wheel', onWheel, { passive: false });
document.getElementById('canvas').innerHTML = '<div class="init-status">Rendering...</div>';
draw();`;
}

async function readConfig() {
  const root = workspaceRoot();
  if (!root) {
    return {};
  }
  const file = path.join(root, "hdlflow.json");
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8"));
  } catch {
    return {};
  }
}

function readConfigSync() {
  const root = workspaceRoot();
  if (!root) {
    return {};
  }
  const file = path.join(root, "hdlflow.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function workspaceRoot() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function setRunning(next) {
  running = next;
  updateStatusBar();
  dependencyProvider?.refresh();
  refreshDebugPanels();
}

function updateStatusBar() {
  const editor = vscode.window.activeTextEditor;
  const isVerilog = editor && ["verilog"].includes(editor.document.languageId);
  if (!isVerilog && !running) {
    statusBar.hide();
    return;
  }
  statusBar.text = running
    ? `$(debug-stop) Stop veri-Flow: ${running.label}`
    : "$(play) Run veri-Flow";
  statusBar.tooltip = running
    ? "Stop the active Verilog simulation"
    : "Run the active Verilog simulation";
  statusBar.command = running
    ? "veriFlow.stopSimulation"
    : "veriFlow.runSimulation";
  statusBar.show();
}

async function newestVcd(dir) {
  try {
    const entries = await fs.promises.readdir(dir);
    const stats = await Promise.all(
      entries
        .filter((name) => name.endsWith(".vcd"))
        .map(async (name) => ({
          file: path.join(dir, name),
          stat: await fs.promises.stat(path.join(dir, name)),
        })),
    );
    stats.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    return stats[0]?.file;
  } catch {
    return undefined;
  }
}

function newerVcd(before, after) {
  return after || before;
}

function shellQuote(value) {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function yosysQuote(value) {
  return `"${value.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
}

function relativePath(file) {
  const root = workspaceRoot();
  return root ? path.relative(root, file) || path.basename(file) : file;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

class RunCodeLensProvider {
  provideCodeLenses(document) {
    const lenses = [];
    const text = document.getText();
    for (const match of text.matchAll(MODULE_RE)) {
      const pos = document.positionAt(match.index);
      const moduleName = match[1];
      const isTestbench =
        /(_tb|\.tb)$/i.test(moduleName) ||
        /(_tb|\.tb)\.(v|sv)$/i.test(document.fileName);
      if (isTestbench) {
        lenses.push(
          new vscode.CodeLens(new vscode.Range(pos, pos), {
            title: "$(play) Run Simulation",
            command: "veriFlow.runSimulation",
            arguments: [document.uri],
          }),
        );
      }
      lenses.push(
        new vscode.CodeLens(new vscode.Range(pos, pos), {
          title: "$(type-hierarchy) Dependency Graph",
          command: "veriFlow.viewDependencyGraph",
          arguments: [document.uri],
        }),
      );
    }
    return lenses;
  }
}

class DependencyProvider {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }
  refresh() {
    this.emitter.fire();
  }
  getTreeItem(item) {
    return item;
  }
  getChildren(item) {
    if (item) {
      const refs = [...moduleIndex.entries()]
        .filter(([, entry]) => entry.file === item.file)
        .map(
          ([name]) =>
            new ModuleItem(
              name,
              item.file,
              vscode.TreeItemCollapsibleState.None,
            ),
        );
      return Promise.resolve(refs);
    }
    const files = new Map();
    for (const [name, entry] of moduleIndex.entries()) {
      if (!files.has(entry.file)) {
        files.set(entry.file, []);
      }
      files.get(entry.file).push(name);
    }
    const actions = [
      new StatusItem(),
      new ActionItem(
        "Run active file",
        "veriFlow.runSimulation",
        "play",
        running
          ? "Simulation already running"
          : "Compile and simulate the active Verilog file",
      ),
      new ActionItem(
        "Stop execution",
        "veriFlow.stopSimulation",
        "debug-stop",
        running ? "Stop the active simulation" : "No active simulation",
      ),
      new ActionItem(
        "Full debug log",
        "veriFlow.openDebugLog",
        "output",
        "Open captured compiler and simulator output",
      ),
      new ActionItem(
        "Output channel",
        "veriFlow.showLog",
        "terminal",
        "Show the veri-Flow output channel",
      ),
      new ActionItem(
        "Dependency graph",
        "veriFlow.viewDependencyGraph",
        "type-hierarchy",
        "Open graph for the active Verilog file",
      ),
      new ActionItem(
        "Schematic viewer",
        "veriFlow.viewSchematic",
        "circuit-board",
        "Open schematic for the active Verilog file",
      ),
      new ActionItem(
        "Verify setup",
        "veriFlow.verifySetup",
        "check",
        "Verify required tools (iverilog, yosys, netlistsvg)",
      ),
    ];
    const moduleFiles = [...files.entries()]
      .sort(([a], [b]) => relativePath(a).localeCompare(relativePath(b)))
      .map(([file, modules]) => new FileItem(file, modules));
    return Promise.resolve([...actions, ...moduleFiles]);
  }
}

class StatusItem extends vscode.TreeItem {
  constructor() {
    super(
      running ? `Running: ${running.label}` : "Idle",
      vscode.TreeItemCollapsibleState.None,
    );
    this.description = running
      ? "simulation active"
      : `${moduleIndex.size} modules indexed`;
    this.iconPath = new vscode.ThemeIcon(running ? "pulse" : "pass");
    this.command = {
      command: "veriFlow.openDebugLog",
      title: "Open Debug Log",
    };
  }
}

class ActionItem extends vscode.TreeItem {
  constructor(label, command, icon, tooltip) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.tooltip = tooltip;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = "veriFlowAction";
    this.command = {
      command,
      title: label,
    };
  }
}

class FileItem extends vscode.TreeItem {
  constructor(file, modules) {
    super(relativePath(file), vscode.TreeItemCollapsibleState.Collapsed);
    this.file = file;
    this.description = `${modules.length} module${modules.length === 1 ? "" : "s"}`;
    this.tooltip = file;
    this.resourceUri = vscode.Uri.file(file);
    this.contextValue = "veriFlowFile";
    this.command = {
      command: "vscode.open",
      title: "Open",
      arguments: [vscode.Uri.file(file)],
    };
  }
}

class ModuleItem extends vscode.TreeItem {
  constructor(name, file, state) {
    super(name, state);
    this.file = file;
    this.description = path.basename(file);
    this.iconPath = new vscode.ThemeIcon("symbol-module");
    this.command = {
      command: "veriFlow.viewDependencyGraph",
      title: "View Dependency Graph",
      arguments: [vscode.Uri.file(file)],
    };
  }
}

function registerSemanticTokens() {
  const legend = new vscode.SemanticTokensLegend(
    ["keyword", "type", "function", "variable", "number", "string", "comment"],
    [],
  );
  return vscode.languages.registerDocumentSemanticTokensProvider(
    { language: "verilog" },
    {
      provideDocumentSemanticTokens(document) {
        const builder = new vscode.SemanticTokensBuilder(legend);
        const text = document.getText();
        const tokens = [];
        const addMatches = (regex, type) => {
          for (const match of text.matchAll(regex)) {
            const pos = document.positionAt(match.index);
            tokens.push({
              line: pos.line,
              character: pos.character,
              length: match[0].length,
              type,
            });
          }
        };
        addMatches(
          /\b(?:module|endmodule|always|assign|begin|end|case|endcase|if|else|for|generate|endgenerate|initial|parameter|localparam)\b/g,
          0,
        );
        addMatches(
          /\b(?:input|output|inout|wire|reg|logic|integer|signed|unsigned)\b/g,
          1,
        );
        addMatches(/\$[A-Za-z_][A-Za-z0-9_$]*\b/g, 2);
        addMatches(
          /\b\d*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+\b|\b\d+(?:_+\d+)*\b/g,
          4,
        );
        let accepted;
        tokens
          .sort(
            (a, b) =>
              a.line - b.line ||
              a.character - b.character ||
              b.length - a.length,
          )
          .forEach((token) => {
            if (
              accepted &&
              token.line === accepted.line &&
              token.character < accepted.character + accepted.length
            ) {
              return;
            }
            accepted = token;
            builder.push(
              token.line,
              token.character,
              token.length,
              token.type,
              0,
            );
          });
        return builder.build();
      },
    },
    legend,
  );
}

module.exports = {
  activate,
  deactivate,
};
