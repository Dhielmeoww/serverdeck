import { useEffect, useState } from 'react';
import { MotionConfig } from 'motion/react';
import BlurText from './BlurText';

/** Judul yang muncul kata per kata. MotionConfig mematuhi setelan kurangi animasi. */
export default function HeadingBlur({ text, className = '', align = 'justify-start' }: { text: string; className?: string; align?: string }) {
  // Kata-katanya dipecah per <span>, jadi diterjemahkan di sini, bukan oleh penerjemah halaman.
  const [shown, setShown] = useState(text);
  useEffect(() => {
    let active = true;
    const sync = () => void import('../../lib/i18n').then(({ t }) => active && setShown(t(text)));
    sync();
    window.addEventListener('app:lang-ready', sync);
    return () => {
      active = false;
      window.removeEventListener('app:lang-ready', sync);
    };
  }, [text]);

  return (
    <MotionConfig reducedMotion="user">
      <div translate="no">
        <BlurText key={shown} text={shown} delay={90} animateBy="words" direction="top" className={`${align} ${className}`} />
      </div>
    </MotionConfig>
  );
}
