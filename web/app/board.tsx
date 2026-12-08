import { assetUrl } from '../lib/api.ts'
import type { FilmView } from '../lib/api.ts'

type Shot = FilmView['shots'][number]

const STATE_LABEL = { missing: 'not made', stale: 'out of date', ready: 'ready' } as const

/** The film as it stands: final cut, cast, and one card per shot. */
export function Board({ film }: { film: FilmView | null }) {
  if (!film) {
    return (
      <div className="placeholder">
        <h2>No film yet</h2>
        <p>The plan appears here as soon as the director writes it: script, cast, and a card for every shot. Pictures and clips fill in as they are rendered.</p>
      </div>
    )
  }
  const final = assetUrl(film.finalAssetId)
  return (
    <>
      <div className="film-head">
        <h2>{film.title}</h2>
        <p className="muted">
          {film.style}. {film.settings.aspectRatio}, {film.settings.resolution}, {film.settings.audio ? 'with sound' : 'silent'}. {film.shots.length} shots, {film.totalSeconds}s.
        </p>
        <p className="money">
          Spent <strong>{film.spentCredits}</strong> of {film.budgetCredits} approved credits.
          {film.stale.length > 0 && (
            <>
              {' '}
              <span className="badge stale">{film.stale.length} steps not up to date</span> Rendering them costs <strong>{film.creditsToUpdate}</strong>.
            </>
          )}
        </p>
        {film.problems.map((problem) => (
          <p key={problem} className="error">{problem}</p>
        ))}
      </div>

      {final && (
        <figure className="final">
          <video key={final} src={final} controls preload="metadata" />
          <figcaption>
            Final cut {!film.finalUpToDate && <span className="badge stale">out of date</span>}
          </figcaption>
        </figure>
      )}

      <h3>Cast and places</h3>
      <div className="cast">
        {[...film.characters, ...film.locations].map((item) => (
          <div key={item.name} className="member">
            {item.referenceAssetId ? <img src={assetUrl(item.referenceAssetId) ?? ''} alt={`Reference picture of ${item.name}`} /> : <div className="thumb empty" />}
            <div>
              <strong>{item.name}</strong>
              <p>{item.description}</p>
            </div>
          </div>
        ))}
      </div>

      <h3>Shots</h3>
      <div className="shots">
        {film.shots.map((shot) => (
          <ShotCard key={shot.shot} shot={shot} />
        ))}
      </div>

      <details className="script">
        <summary>Script</summary>
        <p>{film.script}</p>
      </details>
    </>
  )
}

function ShotCard({ shot }: { shot: Shot }) {
  const picture = assetUrl(shot.keyframeAssetId)
  const clip = assetUrl(shot.clipAssetId)
  return (
    <article className="shot">
      <div className="media">
        {clip ? (
          <video key={clip} src={clip} poster={picture ?? undefined} controls preload="metadata" muted />
        ) : picture ? (
          <img src={picture} alt={`Key picture for shot ${shot.shot}`} />
        ) : (
          <div className="thumb empty">Shot {shot.shot}</div>
        )}
      </div>
      <header>
        <span className="num">{shot.shot}</span>
        <span>{shot.durationS}s</span>
        <span className="muted">{shot.location}</span>
      </header>
      <p>{shot.description}</p>
      <footer>
        <span className="muted">{shot.characters.join(', ') || 'nobody'}</span>
        <span className={`badge ${shot.keyframe}`}>picture {STATE_LABEL[shot.keyframe]}</span>
        <span className={`badge ${shot.clip}`}>clip {STATE_LABEL[shot.clip]}</span>
      </footer>
    </article>
  )
}
