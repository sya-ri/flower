# Viewer interaction proposal

An overview should remain a usable map while a reader decides what to inspect. Opening an owner previously replaced its summary with every primary definition, reran layout, fitted the graph, and opened details at once. These simultaneous changes made it difficult to track the selected location.

```text
FLOWer                 Search
------------------------------
Targets       Architectural lanes
  > Owner A     A ---- B ---- Data
  v Owner B
      Entry 1
      Entry 2
------------------------------
              Selected evidence
```

The proposed disclosure opens only the owner's sidebar entries. Selecting an entry reveals its source-backed paths and related resources. Other owners remain summarized. Returning to the overview restores its previous scale and position. Existing sidebar, bottom-right controls, hover tracing, and evidence tabs retain their roles.

| Action                                | Result                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| Hover a source entry or owner         | Highlight its original upstream and downstream evidence without moving the map. |
| Show handoffs in the display settings | Draw handoff arrows; hovering highlights those leaving the traced nodes.        |
| Open or close an owner in the sidebar | Change only the sidebar's entry list. Preserve graph coordinates and camera.    |
| Select an entry or search result      | Reveal the selected paths and connected resources, then open its evidence.      |
| Select an owner in the graph          | Inspect the owner's relationships and reveal its sidebar entries.               |
| Return to the overview                | Restore the overview's saved camera.                                            |

An edge whose straight line would pass behind other entries, such as `A -> C` beside `A -> B -> C`, detours through the free horizontal channel nearest both ends, so it is not hidden behind `B`.

When a hovered dependency path extends outside the canvas, temporarily pack its visible nodes into the viewport. Preserve the graph-hovered node beneath the pointer, keep architectural column order, and animate the positions and camera for 180 ms using Cytoscape's native `ease-in-out-quart` curve. Leaving restores the original map and camera. Superseding hovers retarget from current positions rather than queueing movements. Keyboard actions remain immediate; coarse pointers do not trigger hover packing, and reduced motion applies the result without spatial animation.

Open analysis evidence from the display settings or the selected flow's details. Each category lists call sites and the evidence used to classify them. The report counts confirmed application gaps and unclassified sites independently. A zero application-gap count is conclusive only when there are no unreviewed sites that could still be application calls.

## Basis and validation

[NN/g's progressive disclosure guidance](https://www.nngroup.com/articles/progressive-disclosure/) recommends keeping the first level manageable and making access to subsequent detail clear. Applying that guidance to graph data is a design choice, not a measured usability result for FLOWer.

[Shneiderman's visualization taxonomy](https://drum.lib.umd.edu/items/155a868e-fb83-4115-9899-9187ea8c0498) distinguishes overview, zoom, detail, relationships, and history. This supports making overview navigation and evidence inspection distinct operations.

[Archambault and Purchase's orientation study](https://eprints.gla.ac.uk/78675/) found benefits from preserving the mental map for the tasks it tested. It motivates retaining the overview camera; it does not establish that all stable layouts outperform all alternatives. [W3C's disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) supplies the button, keyboard, expanded-state, and controlled-content contract.

Browser checks cover unchanged graph size and camera on disclosure, focused entry paths, sibling independence, keyboard search across scopes, and restoring the overview camera. A private real-project preview is used to judge whether readers can open an owner, find an entry, follow its resources, and return without losing their place. Private data is excluded from documentation, tests, commits, and public examples.
