import type { AuthContext } from './public';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
