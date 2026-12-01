# The walkable network is a grid derived from the plan's wall layers

Floor Plans carry no corridor data. Building preparation rasterises the wall, glazing, column, stair and railing layers at one cell per PDF point and treats everything else inside the Building as walkable; doors are gaps because door layers are left out. The Route planner searches that grid directly, weighted to keep to the middle of corridors.

## Considered Options

- **Hand-drawn corridor graph**: accurate, but hours per Floor and it does not scale past a couple of Buildings.
- **Graph extracted by skeletonising the free space**: smaller data, but one more fragile step for no visible gain at this size.

## Consequences

Only plans with drawing layers can be prepared (120 of 206). Each grid is about 0.4 MB. Furniture is ignored, so a Route may cross a lecture hall's seating. Stair and elevator stops are label positions snapped to the nearest walkable cell.
