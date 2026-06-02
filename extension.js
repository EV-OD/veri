const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const HDL_GLOB = '**/*.{v,vh,sv,svh}';
const MODULE_RE = /\bmodule\s+([A-Za-z_][A-Za-z0-9_$]*)\b/g;
const INSTANCE_RE = /^\s*([A-Za-z_][A-Za-z0-9_$]*)\b\s*(?:#\s*\([\s\S]*?\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\b\s*\(/gm;
const RESERVED_INSTANCES = new Set([
  'module', 'endmodule', 'if', 'for', 'while', 'case', 'assign', 'always', 'initial',
  'begin', 'end', 'generate', 'function', 'task', 'primitive'
]);

let moduleIndex = new Map();
let running = null;
let statusBar;
let dependencyProvider;
let output;
let refreshTimer;
let debugRefreshTimer;
let logBuffer = '';
const debugPanels = new Set();
const MAX_LOG_CHARS = 250000;

function activate(context) {
  output = vscode.window.createOutputChannel('veri-Flow');
  dependencyProvider = new DependencyProvider();
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 92);
  statusBar.command = 'veriFlow.runSimulation';
  context.subscriptions.push(output, statusBar);

  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.runSimulation', runSimulation));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.stopSimulation', stopSimulation));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.viewDependencyGraph', viewDependencyGraph));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.viewSchematic', viewSchematic));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.refreshIndex', refreshIndex));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.showLog', showOutputLog));
  context.subscriptions.push(vscode.commands.registerCommand('veriFlow.openDebugLog', openDebugLog));
  context.subscriptions.push(vscode.languages.registerCodeLensProvider({ language: 'verilog' }, new RunCodeLensProvider()));
  context.subscriptions.push(vscode.window.registerTreeDataProvider('veriFlowDependencies', dependencyProvider));
  context.subscriptions.push(registerSemanticTokens());

  const watcher = vscode.workspace.createFileSystemWatcher(HDL_GLOB);
  watcher.onDidCreate(scheduleRefreshIndex);
  watcher.onDidChange(scheduleRefreshIndex);
  watcher.onDidDelete(scheduleRefreshIndex);
  context.subscriptions.push(watcher);

  vscode.window.onDidChangeActiveTextEditor(updateStatusBar, null, context.subscriptions);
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

function logLine(text = '') {
  logText(`${text}\n`);
}

function clearLog() {
  logBuffer = '';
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
  const files = await vscode.workspace.findFiles(HDL_GLOB, '**/{node_modules,.git,build,out,dist,.next,coverage}/**');
  const next = new Map();
  await Promise.all(files.map(async (uri) => {
    try {
      const text = await fs.promises.readFile(uri.fsPath, 'utf8');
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
  }));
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
    if (!RESERVED_INSTANCES.has(moduleName) && !moduleName.startsWith('$')) {
      names.add(moduleName);
    }
  }
  return [...names];
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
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

    let text = '';
    try {
      text = await fs.promises.readFile(realFile, 'utf8');
    } catch (error) {
      missing.add(`${parentModule || 'entry'} -> ${realFile}`);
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
      parents.forEach((from) => edges.push({ from, to: moduleName, missing: false }));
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
  return { nodes: [...nodes.values()], edges, missing: [...missing].sort(), files: orderedFiles };
}

async function runSimulation(uri) {
  const editorFile = uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!editorFile) {
    vscode.window.showWarningMessage('Open a Verilog testbench or source file first.');
    return;
  }
  if (running) {
    const choice = await vscode.window.showWarningMessage('A simulation is already running.', 'Stop it');
    if (choice === 'Stop it') {
      stopSimulation();
    }
    return;
  }

  const config = await readConfig();
  const graph = await resolveDependencyGraph(editorFile);
  const outDir = path.resolve(workspaceRoot() || path.dirname(editorFile), config.paths?.output_dir || 'build');
  await fs.promises.mkdir(outDir, { recursive: true });

  const basename = path.basename(editorFile).replace(/\.(sv|v)$/i, '');
  const binary = path.join(outDir, `${basename}.vvp`);
  const includeArgs = (config.paths?.include_dirs || []).flatMap((dir) => ['-I', path.resolve(workspaceRoot() || '.', dir)]);
  const standard = config.standards?.verilog || 'v2005';
  const compiler = vscode.workspace.getConfiguration('veriFlow').get('compiler') || config.compiler || 'iverilog';
  const files = orderFilesForIverilog(graph.files, editorFile);
  const args = [`-g${normalizeCompilerStandard(standard, compiler)}`, ...includeArgs, '-o', binary, ...files];

  clearLog();
  output.show(true);
  logLine(`veri-Flow simulation`);
  logLine(`Compiler: ${compiler}`);
  logLine(`Entry: ${editorFile}`);
  logLine(`Files:\n${files.map((f) => `  ${f}`).join('\n')}`);
  if (graph.missing.length) {
    logLine(`Missing modules: ${graph.missing.join(', ')}`);
  }

  setRunning({ label: 'Compiling', processes: [] });
  try {
    await runProcess(compiler, args, outDir);
    const vcdBefore = await newestVcd(outDir);
    setRunning({ label: 'Simulating', processes: [] });
    await runProcess('vvp', [binary], outDir);
    const vcdAfter = await newestVcd(outDir);
    vscode.window.showInformationMessage('veri-Flow simulation finished.');
    if (vscode.workspace.getConfiguration('veriFlow').get('autoOpenWaveform')) {
      const vcd = newerVcd(vcdBefore, vcdAfter);
      if (vcd) {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(vcd));
      }
    }
  } catch (error) {
    if (error.message !== 'stopped') {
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
  const value = String(standard || '2005').trim();
  if (!/iverilog$/i.test(String(compiler || ''))) {
    return value;
  }
  const match = value.match(/^v(\d{4}(?:-sv)?)$/i);
  return match ? match[1] : value;
}

function runProcess(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false });
    running?.processes.push(child);
    logLine(`\n$ ${command} ${args.map(shellQuote).join(' ')}`);
    child.stdout.on('data', (data) => logText(data.toString()));
    child.stderr.on('data', (data) => logText(data.toString()));
    child.on('error', (error) => reject(error));
    child.on('close', (code, signal) => {
      if (!running) {
        reject(new Error('stopped'));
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
    vscode.window.showInformationMessage('No veri-Flow simulation is running.');
    return;
  }
  const processes = running.processes || [];
  running = null;
  processes.forEach((child) => {
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 1000);
    } catch {
      // Process may already be gone.
    }
  });
  logLine('\nSimulation stopped.');
  vscode.window.showInformationMessage('veri-Flow simulation stopped.');
  updateStatusBar();
}

async function viewDependencyGraph(uri) {
  const entryFile = uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!entryFile) {
    vscode.window.showWarningMessage('Open a Verilog file first.');
    return;
  }
  const graph = await resolveDependencyGraph(entryFile);
  const panel = vscode.window.createWebviewPanel(
    'veriFlowDependencyGraph',
    `Dependencies: ${path.basename(entryFile)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  panel.webview.html = renderDependencyGraph(graph, entryFile);
}

async function viewSchematic(uri) {
  const entryFile = uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!entryFile) {
    vscode.window.showWarningMessage('Open a Verilog file first.');
    return;
  }
  const graph = await resolveDependencyGraph(entryFile);
  let schematic = makeFallbackSchematic(graph);
  if (vscode.workspace.getConfiguration('veriFlow').get('enableYosysSchematic')) {
    try {
      schematic = await yosysSchematic(entryFile, graph.files);
    } catch (error) {
      logLine(`Yosys schematic fallback: ${error.message}`);
    }
  }
  const panel = vscode.window.createWebviewPanel(
    'veriFlowSchematic',
    `Schematic: ${path.basename(entryFile)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  panel.webview.html = renderSchematic(schematic, entryFile);
}

function showOutputLog() {
  output.show(true);
}

function openDebugLog() {
  const panel = vscode.window.createWebviewPanel(
    'veriFlowDebugLog',
    'veri-Flow Debug Log',
    vscode.ViewColumn.Beside,
    { enableScripts: true }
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

function makeFallbackSchematic(graph) {
  const moduleNames = graph.nodes.map((node) => node.name);
  return {
    kind: 'fallback',
    modules: moduleNames,
    edges: graph.edges.map((edge) => ({ from: edge.from, to: edge.to, label: edge.missing ? 'missing' : '' })),
    stats: { modules: moduleNames.length, cells: graph.edges.length, nets: 0 }
  };
}

function yosysSchematic(entryFile, files) {
  return new Promise((resolve, reject) => {
    const workDir = workspaceRoot() || path.dirname(entryFile);
    const script = [
      `read_verilog ${files.map((file) => yosysQuote(file)).join(' ')}`,
      `hierarchy -auto-top`,
      `proc`,
      `opt`,
      `write_json ${yosysQuote(path.join(os.tmpdir(), `veri-flow-${Date.now()}.json`))}`
    ];
    const jsonPathMatch = script[4].match(/write_json\s+"(.+)"/);
    const jsonPath = jsonPathMatch ? jsonPathMatch[1] : path.join(os.tmpdir(), `veri-flow-${Date.now()}.json`);
    const child = spawn('yosys', ['-q', '-p', script.join('; ')], { cwd: workDir, shell: false });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    child.on('error', reject);
    child.on('close', async (code) => {
      if (code !== 0) {
        reject(new Error(stderr || `yosys exited with code ${code}`));
        return;
      }
      try {
        const data = JSON.parse(await fs.promises.readFile(jsonPath, 'utf8'));
        fs.promises.unlink(jsonPath).catch(() => {});
        resolve(convertYosysJson(data));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function convertYosysJson(data) {
  const modules = data.modules || {};
  const moduleNames = Object.keys(modules);
  const top = moduleNames.find((name) => modules[name].attributes?.top) || moduleNames[0] || 'top';
  const mod = modules[top] || {};
  const cells = Object.entries(mod.cells || {}).map(([name, cell]) => ({
    name,
    type: cell.type || 'cell',
    ports: Object.keys(cell.connections || {})
  }));
  const edges = [];
  cells.forEach((cell) => {
    cell.ports.forEach((port) => edges.push({ from: top, to: cell.name, label: port }));
  });
  return {
    kind: 'yosys',
    top,
    modules: [top, ...cells.map((cell) => `${cell.name}:${cell.type}`)],
    cells,
    edges,
    stats: {
      modules: moduleNames.length,
      cells: cells.length,
      nets: Object.keys(mod.netnames || {}).length
    }
  };
}

function renderDependencyGraph(graph, entryFile) {
  const payload = escapeHtml(JSON.stringify(graph));
  return htmlShell('Dependency Graph', `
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
      <div class="canvas" id="canvas"></div>
      <aside>
        <h2>Resolved Files</h2>
        <ol>${graph.files.map((file) => `<li>${escapeHtml(relativePath(file))}</li>`).join('')}</ol>
        <h2>Missing</h2>
        <div class="chips">${graph.missing.length ? graph.missing.map((name) => `<span>${escapeHtml(name)}</span>`).join('') : '<em>None</em>'}</div>
      </aside>
    </main>
    <script id="payload" type="application/json">${payload}</script>
    <script>${webviewGraphScript()}</script>
  `);
}

function renderSchematic(schematic, entryFile) {
  const payload = escapeHtml(JSON.stringify(schematic));
  return htmlShell('Schematic Viewer', `
    <section class="topbar">
      <div>
        <h1>${escapeHtml(path.basename(entryFile))}</h1>
        <p>${schematic.kind === 'yosys' ? 'Yosys netlist' : 'Structural dependency schematic'} &middot; ${schematic.stats.modules} modules &middot; ${schematic.stats.cells} cells &middot; ${schematic.stats.nets} nets</p>
      </div>
      <div class="actions">
        <button id="zoomIn" title="Zoom in">+</button>
        <button id="zoomOut" title="Zoom out">-</button>
        <button id="fit" title="Fit schematic">Fit</button>
      </div>
    </section>
    <main class="schematic-wrap">
      <div class="canvas schematic" id="canvas"></div>
    </main>
    <script id="payload" type="application/json">${payload}</script>
    <script>${webviewGraphScript(true)}</script>
  `);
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
    background-image:
      linear-gradient(rgba(255,255,255,.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,.035) 1px, transparent 1px);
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
  const status = running ? `Running: ${running.label}` : 'Idle';
  const content = logBuffer || 'No log output yet. Run a simulation to capture compiler and simulator details.';
  return htmlShell('Debug Log', `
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
  `);
}

function webviewGraphScript(isSchematic = false) {
  return `
const data = JSON.parse(document.getElementById('payload').textContent);
const canvas = document.getElementById('canvas');
let scale = 1;
let offset = { x: 0, y: 0 };
let showMissing = true;
let drag = null;
let stage = null;

function layout(data) {
  const rawNames = data.modules || data.nodes.map(n => n.name);
  const names = [...new Set(rawNames.map(n => typeof n === 'string' ? n : n.name))];
  const edges = data.edges || [];
  const top = data.top || (data.nodes && data.nodes[0] && data.nodes[0].name) || names[0] || 'top';
  const levels = new Map([[top, 0]]);
  for (let i = 0; i < names.length + 4; i++) {
    for (const edge of edges) {
      if (levels.has(edge.from) && !levels.has(edge.to)) levels.set(edge.to, levels.get(edge.from) + 1);
    }
  }
  names.forEach(name => { if (!levels.has(name)) levels.set(name, 0); });
  const buckets = new Map();
  names.forEach(name => {
    const level = levels.get(name);
    if (!buckets.has(level)) buckets.set(level, []);
    buckets.get(level).push(name);
  });
  const nodes = names.map(name => {
    const level = levels.get(name);
    const bucket = buckets.get(level);
    const index = bucket.indexOf(name);
    const label = name.length > 30 ? name.slice(0, 27) + '...' : name;
    return {
      name,
      label,
      x: 90 + level * 260,
      y: 70 + index * 104 + (level % 2) * 28,
      w: ${isSchematic ? 184 : 196},
      h: ${isSchematic ? 62 : 56},
      top: name === top,
      missing: edges.some(e => e.to === name && e.missing)
    };
  });
  return { nodes, edges };
}

function draw() {
  const graph = layout(data);
  const visibleEdges = graph.edges.filter(e => showMissing || !e.missing);
  canvas.innerHTML = '<svg viewBox="0 0 1400 900" aria-label="Graph"><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto"><path d="M0,0 L0,6 L9,3 z" fill="#5d6c82"/></marker></defs><g id="stage"></g></svg>';
  stage = canvas.querySelector('#stage');
  updateTransform();
  const byName = new Map(graph.nodes.map(n => [n.name, n]));
  visibleEdges.forEach(edge => {
    const from = byName.get(edge.from);
    const to = byName.get(edge.to);
    if (!from || !to) return;
    const x1 = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const x2 = to.x;
    const y2 = to.y + to.h / 2;
    const mid = Math.max(x1 + 36, (x1 + x2) / 2);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'edge' + (edge.missing ? ' missing' : ''));
    path.setAttribute('d', 'M' + x1 + ',' + y1 + ' C' + mid + ',' + y1 + ' ' + mid + ',' + y2 + ' ' + x2 + ',' + y2);
    stage.appendChild(path);
    if (edge.label) {
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('class', 'edge-label');
      label.setAttribute('x', (x1 + x2) / 2);
      label.setAttribute('y', (y1 + y2) / 2 - 6);
      label.textContent = edge.label;
      stage.appendChild(label);
    }
  });
  graph.nodes.forEach(node => {
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'node' + (node.top ? ' top' : '') + (node.missing ? ' missing' : ''));
    g.setAttribute('transform', 'translate(' + node.x + ' ' + node.y + ')');
    g.innerHTML = '<rect width="' + node.w + '" height="' + node.h + '"></rect><text x="14" y="26">' + escapeSvg(node.label) + '</text><text x="14" y="44" fill="#9aa7b8">' + (node.top ? 'top module' : (${isSchematic ? "'cell / module'" : "'module'"})) + '</text>';
    stage.appendChild(g);
  });
}
function updateTransform() {
  if (stage) {
    stage.setAttribute('transform', 'translate(' + offset.x + ' ' + offset.y + ') scale(' + scale + ')');
  }
}
function escapeSvg(value) {
  return String(value).replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
}
function fit() {
  scale = 1;
  offset = { x: 0, y: 0 };
  updateTransform();
}
document.getElementById('fit')?.addEventListener('click', fit);
document.getElementById('toggle')?.addEventListener('click', () => { showMissing = !showMissing; draw(); });
document.getElementById('zoomIn')?.addEventListener('click', () => { scale = Math.min(2.4, scale + .15); updateTransform(); });
document.getElementById('zoomOut')?.addEventListener('click', () => { scale = Math.max(.35, scale - .15); updateTransform(); });
canvas.addEventListener('pointerdown', event => { drag = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y }; canvas.setPointerCapture(event.pointerId); });
canvas.addEventListener('pointermove', event => {
  if (!drag) return;
  offset.x = drag.ox + event.clientX - drag.x;
  offset.y = drag.oy + event.clientY - drag.y;
  updateTransform();
});
canvas.addEventListener('pointerup', () => { drag = null; });
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  scale = Math.max(.35, Math.min(2.4, scale + (event.deltaY < 0 ? .08 : -.08)));
  updateTransform();
}, { passive: false });
draw();`;
}

async function readConfig() {
  const root = workspaceRoot();
  if (!root) {
    return {};
  }
  const file = path.join(root, 'hdlflow.json');
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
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
  const isVerilog = editor && ['verilog'].includes(editor.document.languageId);
  if (!isVerilog && !running) {
    statusBar.hide();
    return;
  }
  statusBar.text = running ? `$(debug-stop) Stop veri-Flow: ${running.label}` : '$(play) Run veri-Flow';
  statusBar.tooltip = running ? 'Stop the active Verilog simulation' : 'Run the active Verilog simulation';
  statusBar.command = running ? 'veriFlow.stopSimulation' : 'veriFlow.runSimulation';
  statusBar.show();
}

async function newestVcd(dir) {
  try {
    const entries = await fs.promises.readdir(dir);
    const stats = await Promise.all(entries
      .filter((name) => name.endsWith('.vcd'))
      .map(async (name) => ({ file: path.join(dir, name), stat: await fs.promises.stat(path.join(dir, name)) })));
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
  return `"${value.replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
}

function relativePath(file) {
  const root = workspaceRoot();
  return root ? path.relative(root, file) || path.basename(file) : file;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

class RunCodeLensProvider {
  provideCodeLenses(document) {
    const lenses = [];
    const text = document.getText();
    for (const match of text.matchAll(MODULE_RE)) {
      const pos = document.positionAt(match.index);
      const moduleName = match[1];
      const isTestbench = /(_tb|\.tb)$/i.test(moduleName) || /(_tb|\.tb)\.(v|sv)$/i.test(document.fileName);
      if (isTestbench) {
        lenses.push(new vscode.CodeLens(new vscode.Range(pos, pos), {
          title: '$(play) Run Simulation',
          command: 'veriFlow.runSimulation',
          arguments: [document.uri]
        }));
      }
      lenses.push(new vscode.CodeLens(new vscode.Range(pos, pos), {
        title: '$(type-hierarchy) Dependency Graph',
        command: 'veriFlow.viewDependencyGraph',
        arguments: [document.uri]
      }));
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
        .map(([name]) => new ModuleItem(name, item.file, vscode.TreeItemCollapsibleState.None));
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
      new ActionItem('Run active file', 'veriFlow.runSimulation', 'play', running ? 'Simulation already running' : 'Compile and simulate the active Verilog file'),
      new ActionItem('Stop execution', 'veriFlow.stopSimulation', 'debug-stop', running ? 'Stop the active simulation' : 'No active simulation'),
      new ActionItem('Full debug log', 'veriFlow.openDebugLog', 'output', 'Open captured compiler and simulator output'),
      new ActionItem('Output channel', 'veriFlow.showLog', 'terminal', 'Show the veri-Flow output channel'),
      new ActionItem('Dependency graph', 'veriFlow.viewDependencyGraph', 'type-hierarchy', 'Open graph for the active Verilog file'),
      new ActionItem('Schematic viewer', 'veriFlow.viewSchematic', 'circuit-board', 'Open schematic for the active Verilog file')
    ];
    const moduleFiles = [...files.entries()]
      .sort(([a], [b]) => relativePath(a).localeCompare(relativePath(b)))
      .map(([file, modules]) => new FileItem(file, modules));
    return Promise.resolve([...actions, ...moduleFiles]);
  }
}

class StatusItem extends vscode.TreeItem {
  constructor() {
    super(running ? `Running: ${running.label}` : 'Idle', vscode.TreeItemCollapsibleState.None);
    this.description = running ? 'simulation active' : `${moduleIndex.size} modules indexed`;
    this.iconPath = new vscode.ThemeIcon(running ? 'pulse' : 'pass');
    this.command = {
      command: 'veriFlow.openDebugLog',
      title: 'Open Debug Log'
    };
  }
}

class ActionItem extends vscode.TreeItem {
  constructor(label, command, icon, tooltip) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.tooltip = tooltip;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'veriFlowAction';
    this.command = {
      command,
      title: label
    };
  }
}

class FileItem extends vscode.TreeItem {
  constructor(file, modules) {
    super(relativePath(file), vscode.TreeItemCollapsibleState.Collapsed);
    this.file = file;
    this.description = `${modules.length} module${modules.length === 1 ? '' : 's'}`;
    this.tooltip = file;
    this.resourceUri = vscode.Uri.file(file);
    this.contextValue = 'veriFlowFile';
    this.command = {
      command: 'vscode.open',
      title: 'Open',
      arguments: [vscode.Uri.file(file)]
    };
  }
}

class ModuleItem extends vscode.TreeItem {
  constructor(name, file, state) {
    super(name, state);
    this.file = file;
    this.description = path.basename(file);
    this.iconPath = new vscode.ThemeIcon('symbol-module');
    this.command = {
      command: 'veriFlow.viewDependencyGraph',
      title: 'View Dependency Graph',
      arguments: [vscode.Uri.file(file)]
    };
  }
}

function registerSemanticTokens() {
  const legend = new vscode.SemanticTokensLegend(['keyword', 'type', 'function', 'variable', 'number', 'string', 'comment'], []);
  return vscode.languages.registerDocumentSemanticTokensProvider({ language: 'verilog' }, {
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
            type
          });
        }
      };
      addMatches(/\b(?:module|endmodule|always|assign|begin|end|case|endcase|if|else|for|generate|endgenerate|initial|parameter|localparam)\b/g, 0);
      addMatches(/\b(?:input|output|inout|wire|reg|logic|integer|signed|unsigned)\b/g, 1);
      addMatches(/\$[A-Za-z_][A-Za-z0-9_$]*\b/g, 2);
      addMatches(/\b\d*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+\b|\b\d+(?:_+\d+)*\b/g, 4);
      let accepted;
      tokens
        .sort((a, b) => a.line - b.line || a.character - b.character || b.length - a.length)
        .forEach((token) => {
          if (accepted && token.line === accepted.line && token.character < accepted.character + accepted.length) {
            return;
          }
          accepted = token;
          builder.push(token.line, token.character, token.length, token.type, 0);
        });
      return builder.build();
    }
  }, legend);
}

module.exports = {
  activate,
  deactivate
};
