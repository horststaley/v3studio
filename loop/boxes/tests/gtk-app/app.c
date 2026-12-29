// A window with a button that counts its clicks: `app` shows it, and `app --test` clicks the button.
#include <adwaita.h>

typedef struct
{
  int count;
  gboolean test;
  gboolean passed;
} State;

static void
clicked (GtkButton *button, gpointer data)
{
  State *state = data;
  char text[16];
  g_snprintf (text, sizeof text, "%d", ++state->count);
  gtk_button_set_label (button, text);
}

static gboolean
finish (gpointer window)
{
  gtk_window_destroy (window);
  return G_SOURCE_REMOVE;
}

// Waits until the button is on the screen.
static gboolean
click (gpointer window)
{
  GtkWidget *button = adw_application_window_get_content (ADW_APPLICATION_WINDOW (window));
  State *state = g_object_get_data (G_OBJECT (window), "state");
  if (!gtk_widget_get_mapped (button) || gtk_widget_get_width (button) == 0)
    return G_SOURCE_CONTINUE;
  g_signal_emit_by_name (button, "clicked");
  state->passed = g_str_equal (gtk_button_get_label (GTK_BUTTON (button)), "1");
  g_idle_add (finish, window);
  return G_SOURCE_REMOVE;
}

static void
activate (GtkApplication *app, gpointer data)
{
  State *state = data;
  GtkWidget *window = adw_application_window_new (app);
  GtkWidget *button = gtk_button_new_with_label ("0");
  g_signal_connect (button, "clicked", G_CALLBACK (clicked), state);
  adw_application_window_set_content (ADW_APPLICATION_WINDOW (window), button);
  g_object_set_data (G_OBJECT (window), "state", state);
  gtk_window_present (GTK_WINDOW (window));
  if (state->test)
    g_timeout_add (50, click, window);
}

int
main (int argc, char **argv)
{
  State state = { .test = argc > 1 && g_str_equal (argv[1], "--test") };
  AdwApplication *app = adw_application_new ("org.example.Counter", G_APPLICATION_DEFAULT_FLAGS);
  g_signal_connect (app, "activate", G_CALLBACK (activate), &state);
  int status = g_application_run (G_APPLICATION (app), 1, argv);
  g_object_unref (app);
  if (state.test && !state.passed)
    {
      g_printerr ("the button wasn't shown, or didn't count\n");
      return 1;
    }
  return status;
}
