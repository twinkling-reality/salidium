import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Blocks } from "../Blocks";
import { TableOfContents } from "../TableOfContents";
import { findPage, pageHeadings, PAGES } from "../content";

export function generateStaticParams() {
  return PAGES.map((page) => ({ slug: page.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const page = findPage(slug);
  if (!page) return { title: "Salidium Docs" };
  const title = `${page.title}: Salidium Docs`;
  return {
    title,
    description: page.summary,
    alternates: {
      canonical: `/docs/${page.slug}`,
      types: { "text/markdown": `/docs/${page.slug}.md` },
    },
    openGraph: { title, description: page.summary, url: `/docs/${page.slug}`, images: [] },
    twitter: { card: "summary", title, description: page.summary, images: [] },
  };
}

function neighborPages(slug: string) {
  const i = PAGES.findIndex((page) => page.slug === slug);
  return {
    prev: i > 0 ? PAGES[i - 1] : undefined,
    next: i >= 0 ? PAGES[i + 1] : undefined,
  };
}

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const page = findPage(slug);
  if (!page) notFound();

  const { prev, next } = neighborPages(slug);
  const headings = pageHeadings(page);

  return (
    <div className="doc-content-layout">
      <main className="doc-main" id="main" tabIndex={-1}>
        <article>
          <header className="doc-lede">
            <h1>{page.title}</h1>
            <p>{page.summary}</p>
          </header>

          <Blocks blocks={page.blocks} />
        </article>

        {(prev || next) && (
          <nav className="doc-pager" aria-label="Page Navigation">
            {prev ? (
              <Link className="doc-pager-link doc-pager-link--prev" href={`/docs/${prev.slug}`}>
                <span className="doc-pager-label">Previous Page</span>
                <span className="doc-pager-title">{prev.title}</span>
              </Link>
            ) : (
              <span aria-hidden="true" />
            )}
            {next && (
              <Link className="doc-pager-link doc-pager-link--next" href={`/docs/${next.slug}`}>
                <span className="doc-pager-label">Next Page</span>
                <span className="doc-pager-title">{next.title}</span>
              </Link>
            )}
          </nav>
        )}
      </main>

      <TableOfContents headings={headings} />
    </div>
  );
}
