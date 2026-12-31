import { readFileSync } from "node:fs";
import { hasLeadingDirective } from "./hasLeadingDirective.js";

/**
 * Whether the published file of a dependency's module starts with a directive.
 *
 * Vite prepends code to a module in dev (`import.meta.env = {…};`), so the
 * directive may no longer lead `code`. The file on disk settles that: a
 * directive further down in it (a concatenated bundle, an inline `"use server"`
 * in one function) is not a file-level one, and treating the module as if it
 * were would register every export.
 */
export const dependencyHasDirective = (code: string, id: string): boolean => {
  if (!code.includes("use client") && !code.includes("use server")) {
    return false;
  }
  if (hasLeadingDirective(code)) return true;
  try {
    return hasLeadingDirective(readFileSync(id.replace(/[?#].*$/, ""), "utf-8"));
  } catch {
    // Not a file: only `code` can tell.
    return false;
  }
};
