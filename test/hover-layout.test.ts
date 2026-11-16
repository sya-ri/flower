import { test } from "node:test";
import assert from "node:assert/strict";
import { packHover, type HoverItem } from "../src/viewer/hover-layout.ts";

test("hover packing fits dependencies and preserves the pointer anchor", () => {
  const items: HoverItem[] = [
    { id: "screen", column: 0, position: { x: 180, y: 140 }, width: 200, height: 54 },
  ];
  for (let i = 0; i < 15; i++)
    items.push({
      id: `service-${i}`,
      column: 1,
      position: { x: 600, y: 180 + i * 150 },
      width: 200,
      height: 54,
    });
  items.push({ id: "store", column: 2, position: { x: 1300, y: 2400 }, width: 150, height: 50 });
  const result = packHover(items, 1100, 800, "screen");
  assert.deepEqual(result.positions.get("screen"), items[0].position);
  assert.ok(result.scale > 0 && result.scale <= 1);
  for (const item of items) {
    const position = result.positions.get(item.id)!;
    assert.ok(position.x - (item.width * result.scale) / 2 >= 0);
    assert.ok(position.x + (item.width * result.scale) / 2 <= 1100);
    assert.ok(position.y - (item.height * result.scale) / 2 >= 0);
    assert.ok(position.y + (item.height * result.scale) / 2 <= 800);
  }
  const column = items
    .filter((item) => item.column === 1)
    .map((item) => result.positions.get(item.id)!.y);
  assert.equal(new Set(column).size, column.length);
});
