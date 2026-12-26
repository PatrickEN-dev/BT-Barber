import type { Session } from "next-auth";

export const session: { current: Session | null } = { current: null };

export const loginAs = (
  user: { id: string; email: string | null },
  capabilities: { isOwner?: boolean; isBarber?: boolean } = {}
) => {
  session.current = {
    expires: "2999-01-01",
    user: {
      id: user.id,
      email: user.email,
      role: "CUSTOMER",
      theme: "SYSTEM",
      termsAcceptedAt: null,
      termsVersion: null,
      capabilities: { isOwner: false, isBarber: false, barberShopId: null, ...capabilities },
    },
  } as Session;
};

export const logout = () => {
  session.current = null;
};
