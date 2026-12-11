import type { Parent, Root, RootContent } from "mdast";

type Citation = { id: string; href: string };

export function remarkCitationLinks(citations: readonly Citation[] = []) {
  const hrefById = new Map(
    citations
      .filter(({ href }) =>
        /^\/(?:api\/(?:finals|chat)\/|chat\/source\/)/.test(href),
      )
      .map(({ id, href }) => [id.toUpperCase(), href]),
  );
  function replaceReferences(parent: Parent) {
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === "text") {
        return node.value
          .split(/(\[S\d+\])/gi)
          .filter(Boolean)
          .map((value) => {
            const id = /^\[(S\d+)\]$/i.exec(value)?.[1];
            const url = id && hrefById.get(id.toUpperCase());
            const text = { type: "text" as const, value };
            return url
              ? { type: "link" as const, url, children: [text] }
              : text;
          });
      }
      if (
        "children" in node &&
        node.type !== "link" &&
        node.type !== "linkReference"
      )
        replaceReferences(node);
      return [node];
    });
  }
  return (tree: Root) => {
    if (hrefById.size) replaceReferences(tree);
  };
}
