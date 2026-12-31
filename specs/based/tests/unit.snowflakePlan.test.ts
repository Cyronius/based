// Traces: BASED-ESTIMATED-PLAN
import { expect, test } from "bun:test";
import { snowflakePlanTree } from "@based/core/snowflake";
import { parseDuckPlanJson } from "../../../ui/src/duckPlan";

// The two shapes in Snowflake's EXPLAIN documentation: `parent`, and the newer `parentOperators`.
for (const link of [(id: number) => ({ parent: id }), (id: number) => ({ parentOperators: [id] })]) {
  test(`EXPLAIN USING JSON becomes one tree for each step (${Object.keys(link(0))[0]})`, () => {
    const tree = snowflakePlanTree({
      GlobalStats: { partitionsTotal: 2 },
      Operations: [
        [
          { id: 0, operation: "Result", expressions: ["Z1.ID", "Z2.ID"] },
          { id: 1, ...link(0), operation: "InnerJoin", expressions: ["joinKey: (Z2.ID = Z1.ID)"] },
          { id: 2, ...link(1), operation: "TableScan", objects: ["DB.PUBLIC.Z2"], expressions: ["ID"] },
          { id: 3, ...link(1), operation: "TableScan", objects: ["DB.PUBLIC.Z1"] },
        ],
      ],
    });
    const [root, ...rest] = parseDuckPlanJson(JSON.stringify(tree));
    expect(rest).toEqual([]);
    expect(root!.children[0]!.predicate).toBe("Condition: joinKey: (Z2.ID = Z1.ID)");
    expect(root!.children[0]!.children.map((c) => c.object)).toEqual(["DB.PUBLIC.Z2", "DB.PUBLIC.Z1"]);
  });
}
