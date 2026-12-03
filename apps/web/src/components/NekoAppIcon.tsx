// The production icon, as GitHub shows the nekocode app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/nekocode-web-apple-touch-180.png";

export function NekoAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
