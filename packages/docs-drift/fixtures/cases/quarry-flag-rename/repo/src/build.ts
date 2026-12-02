export interface BuildOptions {
  outDir: string;
  drafts: boolean;
  watch: boolean;
}

export async function build(options: BuildOptions): Promise<void> {
  const pages = await collectPages("content", { drafts: options.drafts });
  await renderAll(pages, options.outDir);
  if (options.watch) await watchContent("content", () => renderAll(pages, options.outDir));
}

declare function collectPages(dir: string, opts: { drafts: boolean }): Promise<string[]>;
declare function renderAll(pages: string[], outDir: string): Promise<void>;
declare function watchContent(dir: string, onChange: () => void): Promise<void>;
