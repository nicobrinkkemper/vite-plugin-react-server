// props() runs once for the HTML and once for the flight: a time taken inside it
// would differ between the two and fail hydration.
const renderedAt = new Date().toISOString();

export const props = (url: string) => ({
  url,
  renderedAt,
  users: [
    { id: "ada", name: "Ada Lovelace", bio: "Wrote the first algorithm." },
    { id: "grace", name: "Grace Hopper", bio: "Coined the term debugging." },
    { id: "hedy", name: "Hedy Lamarr", bio: "Invented frequency hopping." },
  ],
});
