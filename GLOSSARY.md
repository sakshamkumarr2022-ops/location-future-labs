# WayIn

Helps a person unfamiliar with a University of Waterloo building find their way from where they are to where they want to go, indoors and between buildings.

## Language

### Places

**Building**:
A campus structure identified by its UW building code (e.g. E7).

**Floor**:
One level of a Building, including basements and mezzanines.
_Avoid_: Level, storey

**Floor Plan**:
The Plant Operations drawing of a single Floor.
_Avoid_: Map, blueprint

**Room**:
A numbered space on a Floor, found by its room number.

**Link**:
An indoor connection between two Buildings, such as a bridge or tunnel.
_Avoid_: Connector, passage

**Entrance**:
A door between a Building and the outdoors.
_Avoid_: Exit, doorway

### Wayfinding

**Start**:
Where the person says they are: a Room or a Pin. The app never detects it.
_Avoid_: Current location, position

**Pin**:
A point the person taps on a Floor Plan to say "I am here".
_Avoid_: Ping, marker

**Destination**:
The place the person wants to reach, always within the UW campus.

**Route**:
A walkable path from a Start to a Destination, on one Floor, across Floors, or between Buildings.
_Avoid_: Directions, path

**Step-free Route**:
A Route that uses no stairs. It makes no promise about ramps or door openers.
_Avoid_: Accessible route

**Instruction**:
One landmark-based stage of a Route, such as "Take the elevator to Floor 3".
_Avoid_: Step, direction

### Views

**Campus Map**:
The outdoor map of all Buildings where a session begins.

**Stack View**:
The optional 3D view showing a Building's Floor Plans layered on top of each other.
_Avoid_: 3D view

### Testing

**QR Code**:
A printed code at a known spot that opens the app with that spot as the Start.
_Avoid_: Banner code, tag

**Test Session**:
One Route begun from a QR Code, recorded from its start to the person's Rating.
_Avoid_: Visit, trip, journey

**Rating**:
The 1 to 5 stars, with an optional comment, a person gives at the end of a Test Session.
_Avoid_: Review, feedback, score

### Assistant

**Chat**:
The conversational way to state a Start and Destination. It interprets the person's words; it never produces a Route itself.
_Avoid_: Bot, LLM
