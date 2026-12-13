const USERS = [
  { id: 1, name: 'Ada', admin: true },
  { id: 2, name: 'Grace', admin: false },
];

/** The user with this id, or undefined. */
export function getUser(id) {
  return USERS.find((user) => user.id === id);
}
