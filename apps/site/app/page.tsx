import { Showcase } from "./Showcase";
import { Story } from "./story/Story";

export default function Home() {
  return (
    <main id="main" className="home" tabIndex={-1}>
      <Showcase />
      <Story />
    </main>
  );
}
