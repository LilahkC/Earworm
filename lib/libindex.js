// "Who has this song": every song a player has (Liked Songs, any playlist, selected for the game
// or not, Deezer lists, pasted songs), remembered by title + artist and by Spotify id, with the
// names of the lists it's in.

/** Adds `source` to the lists of `key` in `map`. True if the key is new. */
function addTo(map, key, source) {
  const fresh = !map.has(key);
  if (fresh) map.set(key, new Set());
  map.get(key).add(source);
  return fresh;
}

export class LibraryIndex {
  constructor() {
    this.byKey = new Map(); // track.key -> Set(list names)
    this.byId = new Map(); // spotify id -> Set(list names)
    this.queued = new Set(); // lists already being read
    this.songs = 0;
  }

  add(tracks, source) {
    for (const t of tracks) {
      if (!t) continue;
      if (t.key && addTo(this.byKey, t.key, source)) this.songs++;
      if (t.spotifyId) addTo(this.byId, t.spotifyId, source);
    }
  }

  addIds(ids, source) {
    for (const id of ids) if (addTo(this.byId, id, source)) this.songs++;
  }

  /** The song left this list (taken out of Liked Songs during the game). */
  remove(track, source) {
    this.byKey.get(track.key)?.delete(source);
    if (track.spotifyId) this.byId.get(track.spotifyId)?.delete(source);
  }

  /** The names of this player's lists that contain the song ([] if none). */
  find(track) {
    return [...new Set([...(this.byKey.get(track.key) || []), ...((track.spotifyId && this.byId.get(track.spotifyId)) || [])])];
  }
}
