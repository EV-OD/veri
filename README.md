# veri-Flow

veri-Flow is a lightweight VS Code extension for Verilog/SystemVerilog projects. It adds syntax highlighting, **one-click simulation** via iverilog/vvp, **live diagnostics** on save, recursive **module dependency resolution**, and webview visualizers for **dependency graphs** and **Yosys-based schematics**.

## Requirements

| Tool | Required For | Install |
|---|---|---|
| **iverilog / vvp** | Simulation (compile + run) | `sudo apt install iverilog` (Linux), [Icarus Verilog](https://bleyer.org/icarus/) (Win/macOS) |
| **yosys** | Schematic viewer | `sudo apt install yosys` (Linux), [Yosys GitHub](https://github.com/YosysHQ/yosys) |
| **netlistsvg** | SVG schematic rendering | `npm install -g netlistsvg` |

Run **Verify Setup** from the sidebar to check which tools are installed.

## Quick Start

1. Open a Verilog (`.v` / `.sv`) file.
2. Click the **▶ Run Simulation** button in the editor toolbar, or use the **CodeLens** link above a testbench module.
3. View compilation output in the **Output** panel (`veri-Flow` channel).
4. Open the **Dependency Graph** or **Schematic** via the toolbar buttons or sidebar.

## Features

### 1. Simulation (iverilog + vvp)

- **CodeLens** — `▶ Run Simulation` appears above any `module` that instantiates other modules (heuristic testbench detection).
- **Toolbar button** — Run/stop controls in the editor title bar.
- **Status bar** — Shows current simulation status; click to run again.
- **VCD auto-open** — When simulation succeeds, the generated `.vcd` file opens automatically (configurable via `veriFlow.autoOpenWaveform`).

### 2. Live Linting (diagnostics on save)

Every time you save a `.v` or `.sv` file, veri-Flow runs `iverilog -Wall` on the entire dependency graph and shows **errors/warnings** as squiggly underlines in the editor and in the **Problems** panel.

- Uses the project's `hdlflow.json` include paths.
- Only shows diagnostics for the saved file (not dependencies).
- Diagnostics clear automatically when the file is fixed.

### 3. Dependency Graph

Opens a webview showing a **layered module dependency graph** (left-to-right flow). The top-level module is on the left, dependencies fan out to the right.

- **Pan**: drag the canvas.
- **Zoom**: scroll wheel or +/- buttons.
- **Fit**: reset zoom/location.
- **Missing**: toggle to highlight unresolved module instantiations.
- **Side panel**: lists resolved source files and missing module names.

### 4. Schematic Viewer (Yosys + netlistsvg)

Generates a **synthesis netlist schematic** using Yosys (`proc` + `opt`) and renders it as SVG via netlistsvg.

- **Pan/Zoom**: same as dependency graph.
- Dark EDA-style theme with rounded cells, color-coded wires (thicker for multi-bit buses), and distinct input/output port colors.
- The SVG is saved to the `build/` directory alongside the Yosys JSON netlist.
- Falls back gracefully if `yosys` or `netlistsvg` is not installed.

### 5. Sidebar Panel

The **veri-Flow** sidebar tree view provides quick access to:

| Item | Action |
|---|---|
| Run active file | Compile and simulate |
| Stop execution | Kill active simulation |
| Full debug log | Captured compiler/simulator output |
| Output channel | VS Code output panel |
| Dependency graph | Open graph for active file |
| Schematic viewer | Open schematic for active file |
| Verify setup | Check installed tools |

Below the actions, the sidebar lists all indexed Verilog modules grouped by file.

### 6. Setup Verification

Click **Verify setup** in the sidebar to check that all required tools (`iverilog`, `vvp`, `yosys`, `netlistsvg`, and the VS Code extension `wavetrace`) are available. Opens a results panel with per-tool status, paths, and installation instructions.

## Configuration

### VS Code Settings (`settings.json`)

| Setting | Default | Description |
|---|---|---|
| `veriFlow.compiler` | `"iverilog"` | Compiler command for Verilog simulation. |
| `veriFlow.enableYosysSchematic` | `true` | Use Yosys + netlistsvg for schematic rendering. |
| `veriFlow.autoOpenWaveform` | `true` | Open generated VCD after successful simulation. |

### Project Config (`hdlflow.json`)

Place `hdlflow.json` in the workspace root to customize the build environment.

#### Full Schema

```jsonc
{
  // Optional. Display name for the project.
  "project_name": "my_project",

  // Optional. Override the compiler (default: iverilog).
  "compiler": "iverilog",

  // Optional. Verilog standard flags.
  "standards": {
    "verilog": "v2005"          // Passed as -g<value> to iverilog
  },

  // Optional. Path configuration.
  "paths": {
    // Directories to add with -I (include search path).
    "include_dirs": ["src/include"],

    // Glob patterns for source files (used in dependency resolution).
    "source_dirs": ["src/**/*.v"],

    // Glob patterns for testbench/simulation files.
    "testbench_dirs": ["sim/**/*.v"],

    // Output directory for compiled binaries, VCD, and schematic files.
    "output_dir": "build"
  },

  // Optional. Top-level module name (used by Yosys schematic generation).
  "toplevel": "processing_element"
}
```

#### Example: NPU Project

```json
{
  "toplevel": "processing_element",
  "paths": {
    "include_dirs": ["src"],
    "output_dir": "build"
  }
}

// Source files are discovered automatically via recursive scan.
```

#### How it works

- `hdlflow.json` is **optional**. Without it, veri-Flow uses sensible defaults (workspace root as the source root, `build/` as output).
- **Glob patterns** under `paths` control which files are indexed for module resolution. If omitted, all `.v`/`.sv` files under the workspace root are scanned.
- **Include directories** are passed as `-I <path>` to both iverilog and Yosys.
- The **toplevel** field is used exclusively by Yosys (`hierarchy -auto-top` can auto-detect the top module, but specifying it explicitly ensures correct hierarchical analysis).

## Commands

All commands are accessible via the Command Palette (`Ctrl+Shift+P`) or editor context menu.

| Command | Description |
|---|---|
| `veri-Flow: Run Simulation` | Compile and simulate the active file |
| `veri-Flow: Stop Simulation` | Kill the running simulation |
| `veri-Flow: View Dependency Graph` | Open dependency graph webview |
| `veri-Flow: View Schematic` | Open Yosys schematic webview |
| `veri-Flow: Show Output Log` | Focus the veri-Flow output channel |
| `veri-Flow: Open Full Debug Log` | Open captured debug log panel |
| `veri-Flow: Refresh Module Index` | Rebuild the cached module index |
| `veri-Flow: Verify Setup` | Check installed toolchain |

## Development

```sh
npm run check       # Syntax check extension.js
npm run package     # Build .vsix (requires @vscode/vsce)
```

Open the folder in VS Code and press `F5` to launch an Extension Development Host.
