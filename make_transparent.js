const { Jimp } = require('jimp');

async function main() {
  try {
    const image = await Jimp.read('./logo.png');
    
    // Scan all pixels
    image.scan(0, 0, image.bitmap.width, image.bitmap.height, function(x, y, idx) {
      const r = this.bitmap.data[idx + 0];
      const g = this.bitmap.data[idx + 1];
      const b = this.bitmap.data[idx + 2];
      
      // If the pixel is close to black, make it transparent
      if (r < 25 && g < 25 && b < 25) {
        this.bitmap.data[idx + 3] = 0; // alpha = 0
      }
    });

    await image.write('./public/logo-transparent.png');
    console.log('Saved transparent logo to public/logo-transparent.png');
  } catch (err) {
    console.error('Error processing image:', err);
  }
}

main();
