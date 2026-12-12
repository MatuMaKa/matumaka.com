import { useEffect } from 'react'
import { FaPlay } from 'react-icons/fa6'
import videos from './videos.json'
import { internalLink } from './router'

export default function VideosPage() {
  useEffect(() => { document.title = 'Videos — MatuMaKa' }, [])
  const latestFirst = [...videos].reverse()

  return (
    <section className="projects videos-page">
      <a className="back" href="/" onClick={internalLink('/')}>← Home</a>
      <h2>Videos I've <em>made.</em></h2>
      <p className="sub">Click one to watch.</p>
      {latestFirst.length === 0 ? (
        <p className="sub">Nothing here yet.</p>
      ) : (
        <div className="grid">
          {latestFirst.map(v => (
            <a key={v.id} className="card" href={`/video/${v.id}`} onClick={internalLink(`/video/${v.id}`)}>
              <div className="thumb play-thumb">
                {v.poster && <img src={v.poster} alt="" loading="lazy" />}
                <span className="play"><FaPlay /></span>
              </div>
              <div className="body">
                <h3>{v.title}</h3>
                {v.description && <p>{v.description}</p>}
              </div>
            </a>
          ))}
        </div>
      )}
    </section>
  )
}
