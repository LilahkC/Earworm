// "Who has this song": every song a player has (Liked Songs, any playlist, selected for the game
// or not, Deezer lists, pasted songs), remembered by title + artist and by Spotify id, with the
// names of the lists it's in.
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
      if (t.key) {
        if (!this.byKey.has(t.key)) {
          this.byKey.set(t.key, new Set());
          this.songs++;
        }
        this.byKey.get(t.key).add(source);
      }
      if (t.spotifyId) {
        if (!this.byId.has(t.spotifyId)) this.byId.set(t.spotifyId, new Set());
        this.byId.get(t.spotifyId).add(source);
      }
    }
  }

  addIds(ids, source) {
    for (const id of ids) {
      if (!this.byId.has(id)) {
        this.byId.set(id, new Set());
        this.songs++;
      }
      this.byId.get(id).add(source);
    }
  }

  /** The song left this list (taken out of Liked Songs during the game). */
  remove(track, source) {
    this.byKey.get(track.key)?.delete(source);
    if (track.spotifyId) this.byId.get(track.spotifyId)?.delete(source);
  }

  /** The names of this player's lists that contain the song ([] if none). */
  find(track) {
    const where = new Set([...(this.byKey.get(track.key) || []), ...(track.spotifyId ? this.byId.get(track.spotifyId) || [] : [])]);
    return [...where];
  }
}
