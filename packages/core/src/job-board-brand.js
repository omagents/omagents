// Registration-based identity for the real Core JobBoard. A caller-supplied
// object cannot join this WeakSet, so maintenance cannot be pointed at a
// synthetic snapshot provider that merely looks like a Board.
const boards = new WeakSet()

export function registerJobBoard(board) {
  if (board !== null && typeof board === "object") boards.add(board)
  return board
}

export function isRegisteredJobBoard(board) {
  return board !== null && typeof board === "object" && boards.has(board)
}
