# veri-Flow

veri-Flow is a lightweight VS Code extension for Verilog projects. It adds syntax highlighting, CodeLens run controls, recursive module dependency resolution, a stop button for active simulations, and clean webview visualizers for dependency graphs and schematics.

## Features

- Verilog/SystemVerilog language registration and syntax highlighting for `.v`, `.vh`, `.sv`, and `.svh`.
- `Run Simulation` CodeLens above testbench modules and editor toolbar commands.
- Recursive dependency graph resolution from instantiated module names to workspace files.
- `Stop Simulation` command and status bar control for active `iverilog`/`vvp` runs.
- Sidebar controls for run, stop, graph, schematic, output channel, and full debug log.
- Live debug log webview for full compiler and simulator stdout/stderr while a run is active.
- Dependency graph webview with pan, zoom, missing-module visibility, and resolved file list.
- Schematic viewer with Yosys JSON support when `yosys` is installed, plus a fallback structural view.
- Debounced workspace indexing to keep the UI responsive in larger HDL projects.

## Optional `hdlflow.json`

```json
{
  "project_name": "example",
  "compiler": "iverilog",
  "standards": {
    "verilog": "2005"
  },
  "paths": {
    "include_dirs": ["src/include"],
    "source_dirs": ["src/**"],
    "testbench_dirs": ["sim/**"],
    "output_dir": "build"
  }
}
```

## Development

Run a syntax check:

```sh
npm run check
```

Open this folder in VS Code and press `F5` to launch an Extension Development Host.
