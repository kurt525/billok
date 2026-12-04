import { DefaultSession } from 'next-auth';

declare module 'next-auth' {
  interface User {
    sessionSecurityVersion?: number;
    browserSessionId?: string;
  }
  interface Session {
    /** Cache-isolation label only; never accepted as authorization. */
    billokViewScope?: string;
    user: {
      id: string;
    } & DefaultSession['user'];
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    id: string;
  }
}
