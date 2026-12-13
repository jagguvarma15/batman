import { getUser } from './users.js';

/** Whether this user may change settings. */
export const isAdmin = (id) => getUser(id)?.admin === true;
