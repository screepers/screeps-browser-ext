/** One document in the client's `rooms.terrain` store. */
interface RoomTerrainDoc {
    _id?: string;
    room?: string;
    terrain?: string;
}

/** A room edge is sealed when every tile on it is wall. */
interface SealedEdges {
    top: boolean;
    right: boolean;
    bottom: boolean;
    left: boolean;
}
