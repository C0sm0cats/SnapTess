import Gtk from 'gi://Gtk?version=4.0';
const [w, h, name] = ARGV;
const app = new Gtk.Application({application_id: `org.snaptess.diag.${name}`});
app.connect('activate', () => {
    const win = new Gtk.ApplicationWindow({application: app, title: name, decorated: false});
    const box = new Gtk.Box(); box.set_size_request(Number(w), Number(h));
    win.set_child(box); win.present();
});
app.run([]);
