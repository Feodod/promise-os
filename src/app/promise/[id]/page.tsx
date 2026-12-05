import { PromiseClient } from "./promise-client";

export const metadata = { title: "Promise — PROMISE.OS" };

export default async function PromisePage(props: PageProps<"/promise/[id]">) {
  const { id } = await props.params;
  return <PromiseClient id={id} />;
}
