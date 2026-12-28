import type { z } from "zod";

// Return a small correction list to the caller. Never echo the argument
// object, SVG fragments, or the errors for every branch of a union.
export function inputError(
  tool: "tasks" | "memory" | "draw" | "edit" | "canvas" | "draft_map",
  error: z.ZodError,
) {
  const hints = error.issues.slice(0, 4).map((issue) => {
    const field = issue.path.at(-1);
    const path = issue.path.join(".") || "arguments";
    let hint = issue.message;
    if (issue.code === "unrecognized_keys") {
      const keys = issue.keys
        .slice(0, 3)
        .map((key) => (/^[\w-]{1,48}$/.test(key) ? key : "(invalid key)"));
      hint = "Remove unsupported fields " + keys.join(", ");
    } else if (issue.code === "invalid_union") {
      if (field === "fill" || field === "stroke")
        hint =
          'Use "accent" or "#RRGGBB". For gradient fills use {"kind":"linear","from":"#99EEFF","to":"#1166CC"}.';
      if (field === "color") hint = "Use #RRGGBB, e.g. #FF3355.";
      if (field === "values")
        hint = "Use 2–32 numbers or 2–32 [x,y] pairs for scale.";
      if (field === "value")
        hint = "Edit one scalar at a time (string, number or boolean).";
    }
    return path + ": " + hint;
  });
  return "Invalid " + tool + ". " + hints.join(" / ").slice(0, 700);
}
