import { Application, Container, Graphics, Sprite, Texture } from 'pixi.js';

export async function mountPet(host, artwork, signal) {
    const app = new Application();
    await app.init({ width: 88, height: 100, preference: 'canvas', autoStart: false,
        backgroundAlpha: 0, autoDensity: true, resolution: Math.min(window.devicePixelRatio || 1, 2) });
    const destroy = () => app.destroy({ removeView: true }, { children: true });
    if (signal.aborted) { destroy(); return; }

    const pet = new Container();
    const shadow = new Graphics().ellipse(44, 94, 22, 3).fill({ color: 0x365687, alpha: .16 });
    const character = new Sprite(Texture.from(artwork));
    character.width = 88;
    character.height = 100;
    const blink = new Graphics()
        .ellipse(41.5, 30, 3, 5).fill(0xffffff).ellipse(48.5, 30, 3, 5).fill(0xffffff)
        .moveTo(39, 30).quadraticCurveTo(41.5, 28, 44, 30)
        .moveTo(46, 30).quadraticCurveTo(48.5, 28, 51, 30)
        .stroke({ color: 0x164275, width: 1.35, cap: 'round' });
    blink.visible = false;
    pet.addChild(character, blink);
    app.stage.addChild(shadow, pet);
    app.render();
    host.append(app.canvas);

    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    let elapsed = 0;
    app.ticker.maxFPS = 30;
    app.ticker.add(ticker => {
        elapsed += ticker.deltaMS;
        const lift = Math.sin(elapsed / 590);
        pet.y = lift * 2.4;
        shadow.scale.set(1 - lift * .13, 1 - lift * .18);
        shadow.position.set(44 * (1 - shadow.scale.x), 94 * (1 - shadow.scale.y));
        blink.visible = elapsed % 4800 > 4650;
    });
    function refresh() {
        if (!document.hidden && !motion.matches) app.start();
        else app.stop();
    }
    refresh();
    motion.addEventListener('change', refresh);
    document.addEventListener('visibilitychange', refresh);
    signal.addEventListener('abort', () => {
        motion.removeEventListener('change', refresh);
        document.removeEventListener('visibilitychange', refresh);
        destroy();
    }, { once: true });
}
