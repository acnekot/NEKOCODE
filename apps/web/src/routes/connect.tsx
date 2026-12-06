import { createFileRoute, redirect } from "@tanstack/react-router";

// `t3 connect` used to finish sign-in here; it now signs in to the relay directly.
export const Route = createFileRoute("/connect")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
