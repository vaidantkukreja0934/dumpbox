/**
 * Parallel native download registry. Each download has its own entry so
 * simultaneous sessions keep independent progress and cancellation.
 */
export const DOWNLOADS = {
  ADD: "downloads/add",
  UPDATE: "downloads/update",
  REMOVE: "downloads/remove",
};

export function downloadsReducer(state, action) {
  switch (action.type) {
    case DOWNLOADS.ADD:
      return [...state, action.entry];
    case DOWNLOADS.UPDATE:
      return state.map((download) =>
        download.id === action.id ? { ...download, ...action.patch } : download,
      );
    case DOWNLOADS.REMOVE:
      return state.filter((download) => download.id !== action.id);
    default:
      return state;
  }
}
