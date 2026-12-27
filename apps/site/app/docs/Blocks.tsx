import { Fragment, type ReactNode } from "react";
import { CodeBlock, CodeTabsBlock } from "./CodeBlocks";
import { CopyCommand } from "./DocsChrome";
import { headingId, type Block } from "./content";
import SHOTS from "./shots.json";

type Shot = { width: number; height: number; light: string; dark: string };

const TOKEN = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
const LINK = /^\[([^\]]+)\]\(([^)]+)\)$/;

/** Where a long name such as SALIDIUM_HISTORY_DAYS may break in the narrow table of a phone. */
function breakable(text: string): ReactNode {
  return text.split(/(?<=_)/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

/** A command keeps its options whole: a line may break at a space, not after a hyphen. */
function InlineCode({ text }: { text: string }): ReactNode {
  return (
    <code>
      {text.split(/(\S*-\S*)/).map((part, i) =>
        part.includes("-") ? (
          <span className="doc-word" key={i}>
            {part}
          </span>
        ) : (
          <Fragment key={i}>{breakable(part)}</Fragment>
        ),
      )}
    </code>
  );
}

export function Inline({ text }: { text: string }): ReactNode {
  return text.split(TOKEN).map((part, i) => {
    if (part.startsWith("`") && part.endsWith("`"))
      return <InlineCode key={i} text={part.slice(1, -1)} />;
    if (part.startsWith("**") && part.endsWith("**"))
      return (
        <strong key={i}>
          <Inline text={part.slice(2, -2)} />
        </strong>
      );
    const link = LINK.exec(part);
    if (link)
      return (
        <a className="doc-link" href={link[2]} key={i}>
          <Inline text={link[1]} />
        </a>
      );
    if (part.startsWith("*") && part.endsWith("*"))
      return (
        <em key={i}>
          <Inline text={part.slice(1, -1)} />
        </em>
      );
    return part;
  });
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  const seenHeadings = new Map<string, number>();
  let section = "Table";

  return blocks.map((block, i) => {
    switch (block.kind) {
      case "p":
        return (
          <p key={i}>
            <Inline text={block.text} />
          </p>
        );
      case "h": {
        section = block.text;
        const base = headingId(block.text) || "section";
        const count = (seenHeadings.get(base) ?? 0) + 1;
        seenHeadings.set(base, count);
        const id = count === 1 ? base : `${base}-${count}`;
        return (
          <h2 id={id} key={i}>
            {block.text}
          </h2>
        );
      }
      case "note":
        return (
          <p className="doc-note" key={i}>
            <Inline text={block.text} />
          </p>
        );
      case "list":
        return (
          <ul key={i}>
            {block.items.map((item, j) => (
              <li key={j}>
                <Inline text={item} />
              </li>
            ))}
          </ul>
        );
      case "command":
        return <CopyCommand command={block.command} key={i} />;
      case "code":
        return <CodeBlock lang={block.lang} title={block.title} code={block.code} key={i} />;
      case "codeTabs":
        return <CodeTabsBlock label={block.label} tabs={block.tabs} key={i} />;
      case "steps":
        return (
          <ol className="doc-steps" key={i}>
            {block.items.map((step, idx) => (
              <li className="doc-step" key={step.title}>
                <span className="doc-step-num" aria-hidden="true">
                  {idx + 1}
                </span>
                <div className="doc-step-body">
                  <h3>{step.title}</h3>
                  <p>
                    <Inline text={step.body} />
                  </p>
                  {step.command && <CopyCommand command={step.command} />}
                  {step.code && (
                    <CodeBlock
                      lang={step.code.lang}
                      title={step.code.title}
                      code={step.code.code}
                    />
                  )}
                </div>
              </li>
            ))}
          </ol>
        );
      case "table":
        return (
          // A wide table scrolls sideways on a phone, so the keyboard has to be able to reach it.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          <div className="doc-table-wrap" key={i} role="region" aria-label={section} tabIndex={0}>
            <table className="doc-table">
              <thead>
                <tr>
                  {block.headers.map((head, j) => (
                    <th key={j} scope="col">
                      <Inline text={head} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c}>
                        <Inline text={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "media":
        return (
          <figure
            className={block.frame === "studio" ? "doc-media doc-media--studio" : "doc-media"}
            key={i}
          >
            <div className="doc-media-stage">
              {block.darkSrc ? (
                <>
                  <img
                    className="shot-light"
                    src={block.src}
                    alt={block.alt}
                    width={block.width}
                    height={block.height}
                  />
                  <img
                    className="shot-dark"
                    src={block.darkSrc}
                    alt={block.alt}
                    width={block.width}
                    height={block.height}
                  />
                </>
              ) : (
                <img
                  src={block.src}
                  alt={block.alt}
                  width={block.width}
                  height={block.height}
                />
              )}
            </div>
            {block.caption && <figcaption className="doc-media-caption">{block.caption}</figcaption>}
          </figure>
        );
      case "shot": {
        const s = (SHOTS as Record<string, Shot>)[block.name];
        if (!s) return null;
        return (
          <figure
            className={block.cropped ? "doc-shot is-cropped" : "doc-shot"}
            key={i}
            tabIndex={0}
            role="group"
            aria-label={block.alt}
          >
            <img
              className="shot-light"
              src={`/docs/${s.light}`}
              srcSet={`/docs/${s.light} 2x`}
              alt={block.alt}
              width={s.width}
              height={s.height}
            />
            <img
              className="shot-dark"
              src={`/docs/${s.dark}`}
              srcSet={`/docs/${s.dark} 2x`}
              alt={block.alt}
              width={s.width}
              height={s.height}
            />
          </figure>
        );
      }
      case "keys":
        return (
          <dl className="doc-terms doc-keys" key={i}>
            {block.items.map(([ks, meaning]) => (
              <div key={ks.join()}>
                <dt>
                  {ks.map((k) => (
                    <kbd key={k}>{k}</kbd>
                  ))}
                </dt>
                <dd>
                  <Inline text={meaning} />
                </dd>
              </div>
            ))}
          </dl>
        );
      case "terms":
        return (
          <dl className="doc-terms" key={i}>
            {block.items.map(([name, meaning]) => (
              <div key={name}>
                <dt>
                  <Inline text={name} />
                </dt>
                <dd>
                  <Inline text={meaning} />
                </dd>
              </div>
            ))}
          </dl>
        );
    }
  });
}
