import React from "react";
import { AppRouter, type User } from "./AppRouter.client.js";

export const Page = ({
  url,
  startedAt,
  users,
}: {
  url: string;
  startedAt: string;
  users: User[];
}) => (
  <main>
    <header>
      <h1>React Router on vite-plugin-react-server</h1>
      <p data-testid="server-stamp">
        Rendered for {url} by a process started at {startedAt}
      </p>
    </header>
    <AppRouter path={"/" + url.replace(/^\/+|\/+$/g, "")} users={users} />
  </main>
);
