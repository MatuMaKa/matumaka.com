import { useEffect, useState } from 'react'
import { FaArrowLeft, FaDownload, FaFilm } from 'react-icons/fa6'
import videos from './videos.json'
import { internalLink } from './router'

const mb = bytes => bytes ? `${(bytes / 1048576).toFixed(1)} MB` : null

export default function VideoPage({ id }) {
  const video = videos.find(v => v.id === id)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    document.title = video ? `${video.title} — MatuMaKa` : 'Video not found — MatuMaKa'
  }, [video])

  if (!video) {
    return (
      <section className="watch">
        <a className="back" href="/videos" onClick={internalLink('/videos')}><FaArrowLeft />All videos</a>
        <h1>Video not found</h1>
        <p className="sub">There is no video with the id <code>{id}</code>. It may have been removed.</p>
      </section>
    )
  }

  return (
    <section className="watch">
      <a className="back" href="/videos" onClick={internalLink('/videos')}><FaArrowLeft />All videos</a>
      <div className="player">
        <video
          key={video.src}
          controls
          playsInline
          preload="metadata"
          poster={video.poster}
          onError={() => setFailed(true)}
        >
          <source src={video.src} type={video.mime || 'video/mp4'} />
        </video>
      </div>
      {failed && (
        <p className="sub error">The video could not be loaded. The file may have been moved or the release asset deleted.</p>
      )}
      <h1>{video.title}</h1>
      {video.description && <p className="sub">{video.description}</p>}
      <div className="meta">
        <a className="ghost" href={video.src} target="_blank" rel="noopener noreferrer"><FaDownload />Download</a>
        {mb(video.size) && <span>{mb(video.size)}</span>}
        {video.uploadedAt && <span>{video.uploadedAt}</span>}
        <span><FaFilm />{video.id}</span>
      </div>
    </section>
  )
}
