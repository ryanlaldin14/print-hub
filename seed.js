/* Print Hub — starter data.
 * Used the first time the site runs (demo mode in the browser, or the Node server).
 * Everything here can be edited or deleted from Mission Control (Admin).
 * UMD: works as a <script> (window.PRINTHUB_SEED) and as a Node module (require).
 */
(function (root) {
  var now = Date.now();
  var day = 86400000;

  var seed = {
    version: 2,

    settings: {
      siteName: 'PRINT HUB',
      tagline: 'Taco Belly Printing // Flight Line Support',
      unitName: '',
      contactEmail: '',
      announcement: '',
      maxQuantity: 10,
      lowStockGrams: 250,
      disclaimer: 'Print Hub is an independent maker project and is not an official U.S. Air Force website or service.'
    },

    materials: [
      {
        id: 'pla', name: 'PLA', aliases: ['PLA+', 'PLA Plus', 'PLA Pro', 'PLA Basic', 'PLA Matte', 'Matte PLA', 'PLA Meta'],
        fullName: 'Polylactic Acid',
        description: 'Easy, crisp detail. Best for indoor display pieces and desk items. Softens around 55 °C.',
        density: 1.24, nozzleTemp: 210, bedTemp: 60, enclosure: false, abrasive: false, flexible: false,
        colors: [
          { name: 'Black', hex: '#1C1C1E', inStock: true, grams: 2850 },
          { name: 'White', hex: '#F2F2F2', inStock: true, grams: 1900 },
          { name: 'Gray', hex: '#8A8D91', inStock: true, grams: 1100 },
          { name: 'Silver', hex: '#B8BCC2', inStock: true, grams: 320 },
          { name: 'Ultramarine Blue', hex: '#00308F', inStock: true, grams: 1650 },
          { name: 'Air Force Blue', hex: '#5D8AA8', inStock: true, grams: 600 },
          { name: 'Red', hex: '#C8102E', inStock: true, grams: 940 },
          { name: 'Gold', hex: '#FFC72C', inStock: true, grams: 150 },
          { name: 'OD Green', hex: '#4B5320', inStock: true, grams: 780 },
          { name: 'Orange', hex: '#FF6A13', inStock: false, grams: 0 }
        ]
      },
      {
        id: 'petg', name: 'PETG', aliases: ['PET-G', 'PETG Basic', 'PETG HF', 'PETG Pro'],
        fullName: 'Polyethylene Terephthalate Glycol',
        description: 'Tough, slightly flexible and chemical resistant. Good all-round choice for functional parts.',
        density: 1.27, nozzleTemp: 240, bedTemp: 80, enclosure: false, abrasive: false, flexible: false,
        colors: [
          { name: 'Black', hex: '#1C1C1E', inStock: true, grams: 1800 },
          { name: 'White', hex: '#F2F2F2', inStock: true, grams: 950 },
          { name: 'Translucent Clear', hex: '#D9EEF5', inStock: true, grams: 700 },
          { name: 'Ultramarine Blue', hex: '#00308F', inStock: true, grams: 1200 },
          { name: 'Red', hex: '#C8102E', inStock: false, grams: 0 }
        ]
      },
      {
        id: 'abs', name: 'ABS', aliases: ['ABS+', 'ABS Pro'],
        fullName: 'Acrylonitrile Butadiene Styrene',
        description: 'Impact tough and heat resistant (~95 °C). Needs an enclosed printer.',
        density: 1.04, nozzleTemp: 250, bedTemp: 100, enclosure: true, abrasive: false, flexible: false,
        colors: [
          { name: 'Black', hex: '#1C1C1E', inStock: true, grams: 1400 },
          { name: 'White', hex: '#F2F2F2', inStock: true, grams: 620 },
          { name: 'Gray', hex: '#8A8D91', inStock: true, grams: 880 }
        ]
      },
      {
        id: 'asa', name: 'ASA', aliases: ['ASA Pro'],
        fullName: 'Acrylonitrile Styrene Acrylate',
        description: 'UV and weather resistant. The pick for anything that lives outside on the flight line.',
        density: 1.07, nozzleTemp: 255, bedTemp: 100, enclosure: true, abrasive: false, flexible: false,
        colors: [
          { name: 'Black', hex: '#1C1C1E', inStock: true, grams: 1250 },
          { name: 'White', hex: '#F2F2F2', inStock: true, grams: 900 },
          { name: 'Desert Tan', hex: '#C2B280', inStock: true, grams: 180 },
          { name: 'OD Green', hex: '#4B5320', inStock: true, grams: 1050 }
        ]
      },
      {
        id: 'tpu', name: 'TPU 95A', aliases: ['TPU', 'TPU 95A HF', 'TPU for AMS', 'Flexible TPU'],
        fullName: 'Thermoplastic Polyurethane',
        description: 'Rubber-like and flexible. Great for bumpers, grips, gaskets and tags. Needs a direct-drive extruder.',
        density: 1.21, nozzleTemp: 225, bedTemp: 50, enclosure: false, abrasive: false, flexible: true,
        colors: [
          { name: 'Black', hex: '#1C1C1E', inStock: true, grams: 760 },
          { name: 'Red', hex: '#C8102E', inStock: true, grams: 410 },
          { name: 'Translucent Clear', hex: '#D9EEF5', inStock: true, grams: 300 }
        ]
      },
      {
        id: 'placf', name: 'PLA-CF', aliases: ['PLA CF', 'PLA Carbon Fiber', 'Carbon Fiber PLA', 'CF-PLA'],
        fullName: 'Carbon Fiber Filled PLA',
        description: 'Matte finish, extra stiff. Abrasive, so it needs a hardened nozzle.',
        density: 1.29, nozzleTemp: 220, bedTemp: 60, enclosure: false, abrasive: true, flexible: false,
        colors: [
          { name: 'Black', hex: '#2A2B2E', inStock: true, grams: 980 },
          { name: 'Gray', hex: '#6E7276', inStock: true, grams: 90 }
        ]
      },
      {
        id: 'pacf', name: 'PA-CF', aliases: ['PA CF', 'PAHT-CF', 'PA6-CF', 'PA12-CF', 'Nylon CF', 'Nylon Carbon Fiber', 'Carbon Fiber Nylon'],
        fullName: 'Carbon Fiber Nylon',
        description: 'Engineering grade: very strong, stiff and heat resistant. Needs a hot, enclosed printer with a hardened nozzle.',
        density: 1.15, nozzleTemp: 290, bedTemp: 100, enclosure: true, abrasive: true, flexible: false,
        colors: [
          { name: 'Black', hex: '#2A2B2E', inStock: true, grams: 400 }
        ]
      }
    ],

    printers: [
      {
        id: 'prn-raptor', name: 'Bambu Lab X1 Carbon', callsign: 'RAPTOR-01', status: 'ready',
        bed: { x: 256, y: 256, z: 256 }, nozzles: [0.4, 0.6], nozzleMaterial: 'Hardened Steel',
        maxHotend: 300, maxBed: 110, enclosed: true, extruder: 'Direct Drive', multiMaterial: 4,
        materials: ['pla', 'petg', 'abs', 'asa', 'tpu', 'placf', 'pacf'],
        location: 'Bay 1', notes: 'AMS loaded with PLA basics.', photo: null, camera: null
      },
      {
        id: 'prn-eagle', name: 'Prusa MK4S', callsign: 'EAGLE-02', status: 'ready',
        bed: { x: 250, y: 210, z: 220 }, nozzles: [0.4], nozzleMaterial: 'Brass',
        maxHotend: 290, maxBed: 120, enclosed: false, extruder: 'Direct Drive', multiMaterial: 1,
        materials: ['pla', 'petg', 'tpu'],
        location: 'Bay 1', notes: '', photo: null, camera: null
      },
      {
        id: 'prn-falcon', name: 'Creality K1 Max', callsign: 'FALCON-03', status: 'printing',
        bed: { x: 300, y: 300, z: 300 }, nozzles: [0.4], nozzleMaterial: 'Hardened Steel',
        maxHotend: 300, maxBed: 100, enclosed: true, extruder: 'Direct Drive', multiMaterial: 1,
        materials: ['pla', 'petg', 'abs', 'asa', 'placf'],
        location: 'Bay 2', notes: '', photo: null, camera: null
      },
      {
        id: 'prn-globemaster', name: 'Elegoo Neptune 4 Max', callsign: 'GLOBEMASTER-04', status: 'maintenance',
        bed: { x: 420, y: 420, z: 480 }, nozzles: [0.4, 0.6], nozzleMaterial: 'Brass',
        maxHotend: 300, maxBed: 100, enclosed: false, extruder: 'Direct Drive', multiMaterial: 1,
        materials: ['pla', 'petg'],
        location: 'Bay 2', notes: 'Waiting on a replacement hotend fan.', photo: null, camera: null
      }
    ],

    library: [
      {
        id: 'lib-coin-stand', name: 'Challenge Coin Display Stand', category: 'Display',
        description: 'Tiered stand that holds up to 12 standard challenge coins at a slight angle. Prints without supports.',
        dims: { x: 90, y: 60, z: 80 },
        sizes: [{ id: 'std', label: 'Standard', scale: 1 }, { id: 'lg', label: 'Large', scale: 1.5 }],
        materials: ['pla', 'petg', 'placf'], filamentGrams: 85, printTime: '3h 10m', featured: true, timesPrinted: 14,
        photos: [], model: null, createdAt: now - 60 * day
      },
      {
        id: 'lib-shadow-board', name: 'Tool Shadow Box Insert', category: 'Shop & Tooling',
        description: 'Foam-replacement insert for tool drawers with outlined pockets for FOD accountability. Send your tool list in the notes.',
        dims: { x: 240, y: 180, z: 30 },
        sizes: [{ id: 'half', label: 'Half', scale: 0.5 }, { id: 'std', label: 'Standard', scale: 1 }, { id: 'xl', label: 'XL', scale: 1.5 }],
        materials: ['pla', 'petg', 'abs', 'asa'], filamentGrams: 420, printTime: '9h 40m', featured: true, timesPrinted: 6,
        photos: [], model: null, createdAt: now - 45 * day
      },
      {
        id: 'lib-rbf-tag', name: '"Remove Before Flight" Key Tag', category: 'Gear & Accessories',
        description: 'Raised-letter key tag with a reinforced lanyard hole. TPU makes a flexible, nearly indestructible version.',
        dims: { x: 120, y: 30, z: 4 },
        sizes: [{ id: 'sm', label: 'Small', scale: 0.75 }, { id: 'std', label: 'Standard', scale: 1 }, { id: 'lg', label: 'Large', scale: 1.5 }],
        materials: ['pla', 'petg', 'tpu'], filamentGrams: 9, printTime: '35m', featured: true, timesPrinted: 40,
        photos: [], model: null, createdAt: now - 90 * day
      },
      {
        id: 'lib-jet-model', name: 'Fighter Jet Desk Model', category: 'Models',
        description: 'Display model on a swept stand. Larger sizes print in sections and are assembled.',
        dims: { x: 180, y: 130, z: 45 },
        sizes: [{ id: 'std', label: '1×', scale: 1 }, { id: 'x15', label: '1.5×', scale: 1.5 }, { id: 'x2', label: '2×', scale: 2 }],
        materials: ['pla', 'placf', 'petg'], filamentGrams: 140, printTime: '6h 20m', featured: false, timesPrinted: 9,
        photos: [], model: null, createdAt: now - 30 * day
      },
      {
        id: 'lib-cable-clips', name: 'Cable Management Clips (10-pack)', category: 'Office',
        description: 'Adhesive-backed clips for routing cables under desks and along consoles.',
        dims: { x: 40, y: 20, z: 15 },
        sizes: [{ id: 'std', label: 'Standard', scale: 1 }, { id: 'lg', label: 'Large', scale: 1.5 }],
        materials: ['pla', 'petg', 'tpu', 'asa'], filamentGrams: 18, printTime: '1h 05m', featured: false, timesPrinted: 22,
        photos: [], model: null, createdAt: now - 20 * day
      },
      {
        id: 'lib-headset-hanger', name: 'Under-Desk Headset Hanger', category: 'Office',
        description: 'Clamp-on hanger for headsets and hearing protection. Fits desk edges up to 35 mm.',
        dims: { x: 70, y: 110, z: 100 },
        sizes: [{ id: 'std', label: 'Standard', scale: 1 }],
        materials: ['pla', 'petg', 'asa'], filamentGrams: 95, printTime: '2h 30m', featured: false, timesPrinted: 11,
        photos: [], model: null, createdAt: now - 12 * day
      },
      {
        id: 'lib-torque-rack', name: 'Torque Wrench Wall Rack', category: 'Shop & Tooling',
        description: 'Wall-mount rack for three click-type torque wrenches with label slots for calibration dates.',
        dims: { x: 300, y: 60, z: 50 },
        sizes: [{ id: 'std', label: 'Standard', scale: 1 }],
        materials: ['petg', 'asa', 'pacf'], filamentGrams: 260, printTime: '7h 15m', featured: false, timesPrinted: 4,
        photos: [], model: null, createdAt: now - 8 * day
      },
      {
        id: 'lib-desk-sign', name: 'Desk Name Plate', category: 'Office',
        description: 'Two-tone name plate. Put the name, rank and office symbol you want in the request notes.',
        dims: { x: 200, y: 60, z: 40 },
        sizes: [{ id: 'std', label: 'Standard', scale: 1 }, { id: 'lg', label: 'Large', scale: 1.25 }],
        materials: ['pla', 'petg', 'placf'], filamentGrams: 110, printTime: '2h 50m', featured: false, timesPrinted: 17,
        photos: [], model: null, createdAt: now - 4 * day
      }
    ],

    requests: [],
    stockOrders: [],
    stockLog: []
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = seed;
  else root.PRINTHUB_SEED = seed;
})(typeof self !== 'undefined' ? self : this);
