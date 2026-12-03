---
layout: home

hero:
  # One tile per letter: each is a solid colour from the gradient, not a blend.
  name: '<span class="tiles"><span>M</span><span>o</span><span>s</span><span>a</span><span>i</span><span>c</span></span>'
  text: Incremental collaboration on geometric, structured data
  actions:
    - theme: brand
      text: Get started
      link: /welcome/
    - theme: alt
      text: Examples
      link: /examples/
    - theme: alt
      text: GitHub
      link: https://github.com/tomvandig/mosaic

features:
  - title: Unopinionated on your data
    details: Any data type, serialized and validated through JSON Schema component schemas.
  - title: Layered, not flattened
    details: A dataset is a history of sections. Later edits set, pass through or delete what came before.
  - title: ECS at heart
    details: Nodes are ids carrying components, so data is decoupled from the use cases that read it.
  - title: Assemblies and types
    details: Parent-child links reuse geometry; native inheritance gives semantic typing.
---

<div class="vp-doc" style="max-width: 960px; margin: 48px auto 0; padding: 0 24px;">

## Edit together

Two editors collaborate on the same glTF file, each its own application with its own copy of the model. Move a part in one
and only that change travels to the other, as a small layer on top of what both started from.
[How it works](/tools/edit#editing-together).

<MosaicEditTogether example="ferrari" height="400" credit="Model: www.vecarz.com" />

## Combine data sources

S1 brings very different sources into one view. It contains an IFC model of a building's eleventh
floor, with more than 9,000 nodes carrying their IFC entities, property sets and quantities. It adds
an SVG underfloor heating plan, and two glTF models: a tree and a helmet. A small archive of ten
nodes imports all four and arranges them into **one scene hierarchy**. The heating plan hangs under
"Eleventh floor", right beside the IFC storey it was drawn for, and the tree is placed three times.

Nothing is flattened into a common format on the way. The IFC elements keep their property sets, and
the plan stays an SVG. Because they all share one tree of nodes, data from one source can point at,
hold or sit beside data from another.

Click any part to see what it carries and which file it came from. A wall shows its IFC class,
property sets and quantities; the heating plan shows its SVG; the helmet shows its glTF mesh. Press
↑ to select what holds the part.

<MosaicViewer example="s1" height="520" inspect caption="S1: an IFC floor, an SVG heating plan and two glTF models, in one scene. Click a part to inspect it." />

## Infrastructure at geospatial scale

Mosaic also handles models measured in kilometres. The Chesapeake Bay Bridge-Tunnel is an IFC 4.3
infrastructure model of bridges, roads, tunnels and marine assets laid out along an alignment. It
was converted to Mosaic with its 18,000 IFC entities, along with their property sets, quantities and
classifications. Every element is a node carrying its IFC data as components, and it can be selected,
inspected and layered on like any other.

The bridge lies on a map of the water it crosses. The map is an SVG drawn in the model's own
coordinates from US Census data, and it is an archive of its own. A third archive of two nodes imports
both and lays the map flat at sea level, the same way S1 combines its sources. The view opens on
Island #2, one of the four man-made islands where the road dives into a tunnel, with the tunnel
portal's headwall selected. Click any other part to see what it carries.

<MosaicViewer example="chesapeake" height="480" inspect caption="The Chesapeake Bay Bridge-Tunnel: an IFC 4.3 bridge, road and tunnel model on an SVG map of the bay. Click a part to inspect it." />

</div>
