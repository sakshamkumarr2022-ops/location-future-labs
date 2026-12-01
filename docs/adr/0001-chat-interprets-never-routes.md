# The Chat interprets, it never produces a Route

The Chat's model only turns the person's words into a Start, a Destination and a Step-free preference; the Route and its Instructions always come from the same Route planner the map uses. A language model asked for directions will invent corridors and turns, and a wrong turn sends the people who rely on this app most the wrong way.

## Considered Options

- **Model writes the directions** from a text description of the building: rejected, unverifiable and wrong often enough to be unsafe.
- **Model picks from precomputed Routes**: rejected, same result as interpreting with more moving parts.

## Consequences

The Chat works with no model at all: a pattern matcher fills the same contract, so the demo does not depend on a key or a network.
