const fs = require('fs');
const path = require('path');

function compile() {
    try {
        const root = __dirname;
        let indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

        // Write to preview.html and gigconnact_preview.html
        fs.writeFileSync(path.join(root, 'preview.html'), indexHtml, 'utf8');
        fs.writeFileSync(path.join(root, 'gigconnact_preview.html'), indexHtml, 'utf8');

        console.log('Successfully generated preview.html and gigconnact_preview.html!');
    } catch (err) {
        console.error('Compilation failed:', err);
    }
}

compile();
